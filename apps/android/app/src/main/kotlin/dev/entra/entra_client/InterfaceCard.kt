package dev.entra.entra_client

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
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
        "Text", "Markdown" -> Text((props.string("text") ?: props.text("content")).take(16000), style = MaterialTheme.typography.bodySmall)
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
            Text(props.strings("columns").joinToString("  ·  "), style = MaterialTheme.typography.titleSmall)
            props.optJSONArray("rows")?.let { rows ->
                repeat(rows.length().coerceAtMost(40)) { index ->
                    val cells = rows.optJSONArray(index)
                    if (cells != null) Text((0 until cells.length().coerceAtMost(12))
                        .joinToString("  ·  ") { cells.optString(it).take(256) })
                }
            }
        }
        "Chart" -> for (point in props.objects("data").take(32)) {
            Text("${point.text("label")}  ${point.opt("value")}", style = MaterialTheme.typography.bodySmall)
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
