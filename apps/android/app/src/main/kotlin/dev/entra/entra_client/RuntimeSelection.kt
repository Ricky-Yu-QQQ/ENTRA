package dev.entra.entra_client

import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.drag
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlin.math.roundToInt
import org.json.JSONObject

internal data class RuntimeChoice(val provider: String = "", val model: String = "", val reasoning: String? = null) {
    fun label(): String = listOf(providerLabel(provider), model, reasoning?.let(::reasoningLabel).orEmpty())
        .filter(String::isNotBlank).joinToString(" · ")

    companion object {
        val saver = listSaver<RuntimeChoice, String>(
            save = { listOf(it.provider, it.model, it.reasoning.orEmpty()) },
            restore = { RuntimeChoice(it[0], it[1], it[2].ifBlank { null }) },
        )
    }
}

private fun providerStatus(provider: JSONObject): String = when (provider.text("status")) {
    "ready" -> "可用"
    "auth_required" -> "需要登录"
    "disabled" -> "已停用"
    else -> "不可用"
}

private val divider: Color @Composable get() = MaterialTheme.colorScheme.outlineVariant
private val muted: Color @Composable get() = MaterialTheme.colorScheme.onSurfaceVariant

@Composable
internal fun RuntimeBadge(kind: String) {
    val dark = LocalDarkAppearance.current
    val icon = when (kind) {
        "codex-app-server" -> if (dark) R.drawable.runtime_codex_dark else R.drawable.runtime_codex_light
        "grok-acp" -> if (dark) R.drawable.runtime_grok_dark else R.drawable.runtime_grok_light
        "opencode-acp" -> if (dark) R.drawable.runtime_opencode_dark else R.drawable.runtime_opencode_light
        "antigravity-acp" -> R.drawable.runtime_antigravity
        else -> null
    }
    val size = 14.dp
    if (icon == null) MobileIcon(R.drawable.kubai_cpu, size)
    else Image(painterResource(icon), null, Modifier.size(if (kind == "codex-app-server") size * 1.6f else size))
}

private fun shortEffort(effort: String?) = when (effort) {
    null -> "默认"
    "medium" -> "Med"
    "minimal" -> "Min"
    "xhigh" -> "XHigh"
    else -> effort.replaceFirstChar { it.uppercase() }
}

internal data class ModelOption(val provider: String, val model: JSONObject) {
    val id = model.text("id")
    val name = model.string("name")?.ifBlank { null } ?: id
    fun matches(query: String, runner: String) = listOf(provider, runner, name, id).any { it.contains(query, true) }
    fun choice(current: RuntimeChoice) = if (current.provider == provider && current.model == id) current
        else RuntimeChoice(provider, id)
}

@Composable
internal fun RuntimePicker(
    workbench: Workbench, current: RuntimeChoice, close: () -> Unit,
    busy: Boolean = false, issue: String? = null, enabled: Boolean = true,
    allowUnchanged: Boolean = false,
    resetAction: Pair<String, () -> Unit>? = null,
    selected: (RuntimeChoice) -> Unit,
) {
    val data = rememberResource(workbench, "api/providers")
    val providers = data.data?.objects("providers").orEmpty()
    var active by rememberSaveable { mutableStateOf(current.provider) }
    var query by rememberSaveable { mutableStateOf("") }
    var draft by rememberSaveable(stateSaver = RuntimeChoice.saver) { mutableStateOf(current) }
    val runner = providers.find { it.text("id") == active } ?: providers.firstOrNull { it.text("status") == "ready" } ?: providers.firstOrNull()
    val catalogs = mutableMapOf<String, Resource>()
    for (entry in providers) {
        val id = entry.text("id")
        if (entry.text("status") == "ready" && (entry == runner || query.isNotBlank())) key(id) {
            catalogs[id] = rememberResource(workbench, "api/providers/$id/models")
        }
    }
    val options = providers.flatMap { entry ->
        val id = entry.text("id")
        catalogs[id]?.data?.objects("models").orEmpty().map { ModelOption(id, it) }
            .filter { it.matches(query.trim(), providerLabel(id, entry.string("name"))) }
    }
    val picked = options.find { it.provider == draft.provider && it.id == draft.model }
    val dismiss = { if (!busy) close() }
    Dialog(dismiss, DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = true)) {
        Box(Modifier.fillMaxSize(), Alignment.Center) {
            Spacer(Modifier.matchParentSize().clickable(interactionSource = null, indication = null,
                onClickLabel = "关闭模型选择", onClick = dismiss))
            Box(Modifier.safeDrawingPadding().imePadding().padding(horizontal = 16.dp, vertical = 16.dp)) {
                RuntimePanel(providers, runner?.text("id"), options, draft, query, { query = it }, {
                    active = it
                    query = ""
                }, { draft = it; active = it.provider; query = "" }, busy, enabled && picked != null && (allowUnchanged || draft != current),
                    { selected(draft) }) {
                    if (resetAction != null) {
                        TextButton(resetAction.second, enabled = !busy && enabled, colors = neutralTextColors()) {
                            Text(resetAction.first)
                        }
                    }
                    ResourceFeedback(data)
                    catalogs.values.forEach { ResourceFeedback(it) }
                    issue?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                    if (!enabled) Text("当前无法修改模型")
                    if (options.isEmpty() && !data.loading && catalogs.values.none { it.loading || it.error != null }) {
                        Text(when {
                            runner == null -> "暂无运行时"
                            query.isNotBlank() -> "没有匹配的模型"
                            runner.text("status") != "ready" -> providerLabel(runner.text("id"), runner.string("name")) + " · " + providerStatus(runner) + "，请在桌面设置中配置运行时"
                            else -> "暂无可选模型"
                        }, Modifier.padding(10.dp), color = muted)
                    }
                }
            }
        }
    }
}

@Composable
internal fun RuntimePanel(
    providers: List<JSONObject>, active: String?, options: List<ModelOption>, draft: RuntimeChoice,
    query: String, search: (String) -> Unit, browse: (String) -> Unit, edit: (RuntimeChoice) -> Unit,
    busy: Boolean, canApply: Boolean, apply: () -> Unit, feedback: @Composable () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val shape = RoundedCornerShape(14.dp)
    CompositionLocalProvider(LocalContentColor provides colors.onSurface) {
        Column(Modifier.widthIn(max = 390.dp).fillMaxWidth().aspectRatio(730f / 516f)
            .clip(shape).background(colors.surfaceContainer).border(1.dp, divider, shape)
            .pointerInput(Unit) { detectTapGestures {} }) {
            Row(Modifier.fillMaxWidth().height(44.dp).padding(horizontal = 11.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
                MobileIcon(R.drawable.kubai_search, 13.dp, muted)
                BasicTextField(query, search, Modifier.weight(1f).semantics { contentDescription = "搜索模型和运行时" },
                    enabled = !busy, singleLine = true, cursorBrush = SolidColor(colors.onSurface),
                    textStyle = MaterialTheme.typography.bodySmall.copy(color = colors.onSurface, fontSize = 13.sp)) { field ->
                    Box(contentAlignment = Alignment.CenterStart) {
                        if (query.isEmpty()) Text("搜索模型和运行时", fontSize = 13.sp, color = muted, maxLines = 1)
                        field()
                    }
                }
                if (query.isNotEmpty()) Text("×", Modifier.clickable { search("") }.padding(horizontal = 6.dp))
            }
            HorizontalDivider(color = divider)
            Row(Modifier.weight(1f)) {
                Column(Modifier.width(44.dp).verticalScroll(rememberScrollState()).padding(vertical = 3.dp),
                    horizontalAlignment = Alignment.CenterHorizontally) {
                    for (provider in providers) {
                        val id = provider.text("id")
                        val name = providerLabel(id, provider.string("name"))
                        Box(Modifier.size(36.dp).clip(RoundedCornerShape(6.dp))
                            .background(if (id == active) colors.surfaceContainerHigh else Color.Transparent)
                            .semantics { contentDescription = "$name · ${providerStatus(provider)}"; selected = id == active }
                            .clickable(enabled = !busy) { browse(id) }, Alignment.Center) {
                            RuntimeBadge(provider.string("kind") ?: id)
                        }
                    }
                }
                VerticalDivider(color = divider)
                Column(Modifier.weight(1f).padding(end = 9.dp)) {
                    feedback()
                    key(active, query) {
                        LazyColumn {
                            items(options, key = { "${it.provider}/${it.id}" }) { option ->
                                val checked = draft.provider == option.provider && draft.model == option.id
                                Row(Modifier.fillMaxWidth().heightIn(min = 40.dp)
                                    .background(if (checked) colors.surfaceContainerHigh else Color.Transparent)
                                    .semantics { selected = checked }.clickable(enabled = !busy) { edit(option.choice(draft)) }
                                    .padding(horizontal = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                                    if (query.isNotBlank()) RuntimeBadge(option.provider)
                                    Text(option.name, Modifier.weight(1f), fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    if (checked) MobileIcon(R.drawable.kubai_check, 13.dp, muted)
                                }
                            }
                        }
                    }
                }
            }
            HorizontalDivider(color = divider)
            Row(Modifier.fillMaxWidth().height(44.dp).padding(horizontal = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                val model = options.find { it.provider == draft.provider && it.id == draft.model }?.model
                val levels = model?.strings("reasoningEfforts").orEmpty()
                val default = model?.string("defaultReasoningEffort")
                val efforts = if (levels.isNotEmpty() && default !in levels) listOf(null) + levels else levels
                val effort = draft.reasoning ?: default
                Text(if (model == null) "—" else shortEffort(effort), Modifier.width(40.dp)
                    .clickable(enabled = !busy && draft.reasoning != null && model != null, onClickLabel = "恢复默认推理强度") {
                        edit(draft.copy(reasoning = null))
                    }, fontSize = 13.sp, maxLines = 1)
                if (efforts.size > 1) {
                    val index = efforts.indexOf(effort).coerceAtLeast(0)
                    EffortSlider(efforts, index, busy) { edit(draft.copy(reasoning = it)) }
                } else Spacer(Modifier.width(1.dp))
                Spacer(Modifier.weight(1f))
                Row(Modifier.widthIn(min = 52.dp).height(36.dp).border(1.dp, if (canApply) colors.onSurfaceVariant else divider, shape)
                    .clickable(enabled = canApply && !busy, onClick = apply)
                    .padding(horizontal = 10.dp)
                    .semantics { contentDescription = "应用模型设置" },
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center) {
                    Text(if (busy) "保存中" else "应用", fontSize = 13.sp,
                        color = if (canApply) colors.onSurface else muted)
                }
            }
        }
    }
}

@Composable
private fun EffortSlider(levels: List<String?>, index: Int, busy: Boolean, change: (String?) -> Unit) {
    val onChange by rememberUpdatedState(change)
    val colors = MaterialTheme.colorScheme
    val last = levels.lastIndex
    Box(Modifier.fillMaxWidth(.56f).fillMaxHeight().semantics {
        contentDescription = "推理强度"
        stateDescription = levels[index]?.let(::reasoningLabel) ?: "默认"
        progressBarRangeInfo = ProgressBarRangeInfo(index.toFloat(), 0f..last.toFloat(), last - 1)
        if (busy) disabled() else setProgress { target ->
            onChange(levels[target.roundToInt().coerceIn(0, last)])
            true
        }
    }.pointerInput(levels, busy) {
        if (busy) return@pointerInput
        val inset = 6.dp.toPx()
        fun update(x: Float) {
            val fraction = ((x - inset) / (size.width - 2 * inset).coerceAtLeast(1f)).coerceIn(0f, 1f)
            onChange(levels[(fraction * last).roundToInt()])
        }
        awaitEachGesture {
            val down = awaitFirstDown()
            down.consume()
            update(down.position.x)
            drag(down.id) { it.consume(); update(it.position.x) }
        }
    }, Alignment.Center) {
        Canvas(Modifier.fillMaxWidth().height(12.dp)) {
            val radius = size.height / 2
            val stride = (size.width - radius * 2) / last
            val center = androidx.compose.ui.geometry.Offset(radius + stride * index, radius)
            val corner = androidx.compose.ui.geometry.CornerRadius(radius)
            drawRoundRect(colors.outlineVariant, cornerRadius = corner)
            drawRoundRect(colors.onSurface, size = size.copy(width = center.x + radius), cornerRadius = corner)
            for (i in levels.indices) {
                drawCircle(if (i < index) colors.surface else colors.onSurfaceVariant, 1.8.dp.toPx(), center.copy(x = radius + stride * i))
            }
            drawCircle(Color.Gray, 9.dp.toPx(), center)
            drawCircle(colors.surface, 8.dp.toPx(), center)
        }
    }
}

@Composable
internal fun RuntimeSheet(model: Workbench, bot: Bot, workspace: Thread? = null, workspaceDefault: Boolean = false, close: () -> Unit) {
    var busy by remember { mutableStateOf(false) }
    var issue by remember { mutableStateOf<String?>(null) }
    val override = if (workspaceDefault) bot.workspaceRuntime else workspace?.runtimeOverride
    val current = if (override != null) RuntimeChoice(override.providerId, override.modelName, override.reasoningEffort)
        else RuntimeChoice(bot.provider, bot.model, bot.reasoning)
    val running = if (workspaceDefault) false else if (workspace != null) model.isRunning(ChatKey(workspace.id)) else model.assistantRunning(bot.id)
    val reset: Pair<String, () -> Unit>? = if (workspace != null && override != null) {
        "恢复继承 Bot 默认" to {
            busy = true
            issue = null
            model.switchWorkspaceRuntime(ChatKey(workspace.id), null, done = { busy = false }, onError = { issue = it }, applied = close)
        }
    } else null
    RuntimePicker(model, current, close, busy, issue, model.connected && !running,
        allowUnchanged = (workspaceDefault || workspace != null) && override == null, resetAction = reset) { choice ->
        busy = true
        issue = null
        if (workspace != null) {
            model.switchWorkspaceRuntime(
                ChatKey(workspace.id),
                RuntimeOverride(choice.provider, choice.model, choice.reasoning),
                done = { busy = false },
                onError = { issue = it },
                applied = close,
            )
        } else {
            val path = if (workspaceDefault) "workspace-runtime" else "provider"
            model.mutate("api/agents/${bot.id}/$path", json("providerId" to choice.provider, "modelName" to choice.model,
                "reasoningEffort" to (choice.reasoning ?: JSONObject.NULL)), method = "PATCH", done = { busy = false }, onError = { issue = it }) {
                model.acceptBot(it)
                close()
            }
        }
    }
}
