package dev.entra.entra_client

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.json.JSONObject

@Composable
internal fun InterfaceCard(
    surface: JSONObject, model: Workbench, chat: ChatKey, runId: String?, messageId: String?,
) {
    if (surface.text("version").ifBlank { "0.9.1" } != "0.9.1") return
    val id = surface.text("surfaceId")
    val instanceKey = surface.string("instanceKey")
    val components = remember(surface) { surface.objects("components").take(128).associateBy { it.text("id") } }
    val root = components[surface.text("rootId")] ?: return
    val fields = remember(id, instanceKey) { mutableStateMapOf<String, String>() }
    var busy by remember(id, instanceKey) { mutableStateOf(false) }
    var accepted by remember(id, instanceKey) { mutableStateOf(false) }
    var error by remember(id, instanceKey) { mutableStateOf<String?>(null) }
    val complete = accepted || surface.optBoolean("submitted")
    val enabled = !chat.group && !busy && !complete && (messageId != null || runId != null)

    val send: (String, String, List<JSONObject>) -> Unit = { componentId, action, form ->
        val component = components[componentId]?.optJSONObject("props") ?: JSONObject()
        val payload = JSONObject()
        component.optJSONObject("payload")?.let { defaults ->
            for (key in defaults.keys()) payload.put(key, defaults.opt(key))
        }
        val missing = form.any { field ->
            val props = field.optJSONObject("props") ?: JSONObject()
            val value = fields[field.fieldName()] ?: props.text("initialValue")
            payload.put(field.fieldName(), value)
            props.optBoolean("required") && value.isBlank()
        }
        if (missing) {
            error = "请填写必填项"
        } else {
            val request = json("surfaceId" to id, "componentId" to componentId, "actionName" to action, "payload" to payload)
            instanceKey?.let { request.put("instanceKey", it) }
            messageId?.let { request.put("targetMessageId", it) }
            if (messageId == null) runId?.let { request.put("targetRunId", it) }
            busy = true
            error = null
            model.mutate("api/conversations/${chat.id}/a2ui-action", request, done = { busy = false }, onError = { error = it }) {
                if (it.optBoolean("accepted")) accepted = true else error = "工作区未接受此操作"
            }
        }
    }

    Surface(color = MaterialTheme.colorScheme.surfaceContainerHigh, shape = MaterialTheme.shapes.medium) {
        Column(Modifier.fillMaxWidth().padding(10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            surface.string("title")?.let { Text(it, style = MaterialTheme.typography.titleSmall) }
            Node(root, components, fields, enabled, send)
            if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
            if (complete) Text("已提交", style = MaterialTheme.typography.labelMedium)
            error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        }
    }
}

private fun JSONObject.fieldName() = optJSONObject("props")?.string("name") ?: text("id")

@Composable
private fun Node(
    item: JSONObject,
    components: Map<String, JSONObject>,
    fields: MutableMap<String, String>,
    enabled: Boolean,
    send: (String, String, List<JSONObject>) -> Unit,
    parents: Set<String> = emptySet(),
    form: List<JSONObject> = emptyList(),
    formAction: String = "submit",
) {
    val id = item.text("id")
    if (id in parents || parents.size >= 12) return
    val props = item.optJSONObject("props") ?: JSONObject()
    val children = item.strings("children").take(32).distinct().mapNotNull(components::get)
    when (item.text("type")) {
        "Card", "Form" -> {
            val isForm = item.text("type") == "Form"
            val action = if (isForm) props.string("actionName") ?: "submit" else formAction
            val descendants = if (isForm) collectFields(item, components) else form
            props.string("title")?.let { Text(it, style = MaterialTheme.typography.titleSmall) }
            props.string("subtitle")?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
            for (child in children) key(child.text("id")) {
                Node(child, components, fields, enabled, send, parents + id, descendants, action)
            }
            if (isForm && children.none { it.text("type") == "Button" }) Button({ send(id, action, descendants) }, enabled = enabled, colors = inverseButtonColors()) {
                Text(props.string("submitLabel") ?: "提交")
            }
        }
        "Text" -> Text((props.string("text") ?: props.text("content")).take(16000), style = MaterialTheme.typography.bodySmall)
        "Markdown" -> {
            val md = (props.string("text") ?: props.text("content")).take(16000)
            if (md.isNotBlank()) SelectionContainer { MessageText(md) }
        }
        "Button" -> Button({
            val action = props.string("actionName") ?: formAction
            send(id, action, if (props.optBoolean("submit") || action == formAction) form else emptyList())
        }, enabled = enabled, colors = inverseButtonColors()) { Text(props.string("label") ?: "提交") }
        "Input" -> {
            val name = item.fieldName()
            OutlinedTextField(fields[name] ?: props.text("initialValue"), { fields[name] = it }, shape = androidx.compose.foundation.shape.RoundedCornerShape(14.dp),
                modifier = Modifier.fillMaxWidth(), label = { Text(props.string("label") ?: name) }, enabled = enabled)
        }
        "Select" -> {
            val name = item.fieldName()
            val array = props.optJSONArray("options")
            val choices = array?.let { options ->
                (0 until options.length().coerceAtMost(64)).mapNotNull { index ->
                    when (val option = options.opt(index)) {
                        is String -> option to option
                        is JSONObject -> option.string("value")?.let { it to (option.string("label") ?: it) }
                        else -> null
                    }
                }
            }.orEmpty()
            Choice(props.string("label") ?: name, if (enabled) choices else emptyList(),
                fields[name] ?: props.text("initialValue")) { fields[name] = it }
        }
        "Approval" -> {
            Text(props.string("summary") ?: "需要审批")
            props.string("commandOrArgs")?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilledTonalButton({ send(id, "reject", emptyList()) }, enabled = enabled) { Text("拒绝") }
                Button({ send(id, "approve", emptyList()) }, enabled = enabled, colors = inverseButtonColors()) { Text("批准") }
            }
        }
        "Progress" -> {
            val fraction = props.optDouble("value", props.optDouble("percent", 0.0) / 100)
                .takeIf(Double::isFinite)?.coerceIn(0.0, 1.0)?.toFloat() ?: 0f
            Text(props.string("label") ?: "进度")
            LinearProgressIndicator({ fraction }, Modifier.fillMaxWidth())
        }
        "Table" -> {
            val colors = MaterialTheme.colorScheme
            val columns = props.strings("columns").take(12)
            val rowsJson = props.optJSONArray("rows")
            val rows = List(rowsJson?.length()?.coerceAtMost(40) ?: 0) { idx ->
                val cells = rowsJson?.optJSONArray(idx)
                List(maxOf(columns.size, cells?.length()?.coerceAtMost(12) ?: 0)) { c ->
                    cells?.optString(c).orEmpty().take(256)
                }
            }
            if (columns.isNotEmpty() || rows.isNotEmpty()) {
                val colCount = maxOf(columns.size, rows.maxOfOrNull(List<String>::size) ?: 0)
                val border = colors.outlineVariant
                Column(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())
                    .clip(RoundedCornerShape(10.dp)).border(BorderStroke(1.dp, border), RoundedCornerShape(10.dp))) {
                    if (columns.isNotEmpty()) {
                        Row(Modifier.background(colors.surfaceContainer)) {
                            for (c in 0 until colCount) {
                                Box(Modifier.widthIn(min = 84.dp, max = 220.dp)
                                    .border(BorderStroke(0.5.dp, border))
                                    .padding(horizontal = 10.dp, vertical = 7.dp)) {
                                    Text(columns.getOrNull(c).orEmpty(), style = MaterialTheme.typography.labelSmall,
                                        fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                }
                            }
                        }
                    }
                    for (cells in rows) {
                        Row {
                            for (c in 0 until colCount) {
                                Box(Modifier.widthIn(min = 84.dp, max = 220.dp)
                                    .border(BorderStroke(0.5.dp, border))
                                    .padding(horizontal = 10.dp, vertical = 7.dp)) {
                                    Text(cells.getOrNull(c).orEmpty(), style = MaterialTheme.typography.bodySmall,
                                        maxLines = 3, overflow = TextOverflow.Ellipsis)
                                }
                            }
                        }
                    }
                }
            }
        }
        "Chart" -> {
            val colors = MaterialTheme.colorScheme
            val points = props.objects("data").take(32)
            val maxValue = points.mapNotNull { it.optDouble("value").takeIf(Double::isFinite) }.maxOrNull()?.coerceAtLeast(0.0) ?: 0.0
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                for (point in points) {
                    val value = point.optDouble("value").takeIf(Double::isFinite) ?: 0.0
                    val fraction = if (maxValue > 0.0) (value / maxValue).coerceIn(0.0, 1.0).toFloat() else 0f
                    val displayValue = point.opt("value")?.toString().orEmpty()
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(point.text("label"), Modifier.widthIn(min = 48.dp, max = 96.dp),
                            style = MaterialTheme.typography.labelSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Box(Modifier.weight(1f).height(8.dp).clip(RoundedCornerShape(4.dp))
                            .background(colors.outlineVariant.copy(alpha = 0.45f))) {
                            if (fraction > 0f) {
                                Box(Modifier.fillMaxHeight().fillMaxWidth(fraction).clip(RoundedCornerShape(4.dp))
                                    .background(colors.primary))
                            }
                        }
                        MonoLabel(displayValue, Modifier.widthIn(min = 32.dp))
                    }
                }
            }
        }
        "FileList" -> for (file in props.objects("files").take(32)) {
            Text(file.string("name") ?: file.text("path"), style = MaterialTheme.typography.bodySmall)
        }
    }
}

private fun collectFields(root: JSONObject, components: Map<String, JSONObject>): List<JSONObject> {
    val seen = mutableSetOf<String>()
    fun visit(item: JSONObject, depth: Int): List<JSONObject> {
        if (!seen.add(item.text("id")) || depth >= 12) return emptyList()
        return when (item.text("type")) {
            "Select", "Input" -> listOf(item)
            "Form" -> if (depth > 0) emptyList() else item.strings("children").take(32).mapNotNull(components::get)
                .flatMap { visit(it, depth + 1) }
            else -> item.strings("children").take(32).mapNotNull(components::get).flatMap { visit(it, depth + 1) }
        }
    }
    return visit(root, 0)
}

@Composable
internal fun MobileInterfaceCatalog() {
    fun node(id: String, type: String, props: JSONObject, vararg children: String) =
        json("id" to id, "type" to type, "props" to props, "children" to org.json.JSONArray(children.toList()))
    val examples = remember {
        listOf(
            "内容与布局" to listOf(
                node("root", "Card", json("title" to "工作区检查"), "body", "note"),
                node("body", "Text", json("text" to "检查已完成。")),
                node("note", "Markdown", json("text" to "下一步：核对构建记录。")),
            ),
            "表单" to listOf(
                node("root", "Form", json("title" to "发布设置", "submitLabel" to "保存示例"), "note", "channel"),
                node("note", "Input", json("label" to "发布说明", "name" to "note", "required" to true)),
                node("channel", "Select", json("label" to "发布渠道", "name" to "channel",
                    "options" to org.json.JSONArray(listOf("预览", "稳定")), "initialValue" to "预览")),
            ),
            "审批" to listOf(node("root", "Approval", json("summary" to "批准生成发布报告？"))),
            "进度" to listOf(node("root", "Progress", json("label" to "校验文件", "value" to .7))),
            "表格" to listOf(node("root", "Table", JSONObject("""{"columns":["检查项","状态"],"rows":[["构建","通过"],["测试","通过"]]}"""))),
            "图表" to listOf(node("root", "Chart", JSONObject("""{"data":[{"label":"周一","value":12},{"label":"周二","value":16}]}"""))),
            "文件列表" to listOf(node("root", "FileList", JSONObject("""{"files":[{"name":"检查结果.md"},{"name":"构建记录.txt"}]}"""))),
        )
    }
    RecordList {
        for ((title, example) in examples) {
            val fields = remember(title) { mutableStateMapOf<String, String>() }
            var response by remember(title) { mutableStateOf<String?>(null) }
            Panel {
                Column(Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(title, style = MaterialTheme.typography.titleMedium)
                    Node(example.first(), example.associateBy { it.text("id") }, fields, true, send = { _, action, form ->
                        val missing = form.any { field ->
                            val props = field.optJSONObject("props")
                            props?.optBoolean("required") == true && (fields[field.fieldName()] ?: props.text("initialValue")).isBlank()
                        }
                        response = when {
                            missing -> "请填写必填项"
                            action == "approve" -> "示例已批准"
                            action == "reject" -> "示例已拒绝"
                            else -> "示例已提交"
                        }
                    })
                    response?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
                }
            }
        }
    }
}
