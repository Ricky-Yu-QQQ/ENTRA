package dev.entra.entra_client

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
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

@Composable
private fun RuntimeBadge(provider: String, name: String) {
    val accent = when (provider) {
        "codex-app-server" -> Color(0xFF809BFA)
        "grok-acp" -> MaterialTheme.colorScheme.onSurface
        "opencode-acp" -> Color(0xFF62C6A3)
        else -> MaterialTheme.colorScheme.primary
    }
    Box(Modifier.size(35.dp).background(accent.copy(alpha = .14f), RoundedCornerShape(10.dp)),
        contentAlignment = Alignment.Center) {
        Text(name.firstOrNull()?.uppercase().orEmpty(), color = accent, style = MaterialTheme.typography.titleMedium)
    }
}

@Composable
private fun RuntimeRows(data: Resource, current: String = "", choose: (String) -> Unit) {
    ResourceFeedback(data)
    val providers = data.data?.objects("providers").orEmpty()
    if (data.data != null && providers.isEmpty()) EmptyState("暂无运行时", "在 Mac 的「运行时」中连接后即可选择。")
    val groups = listOf("可用" to providers.filter { it.text("status") == "ready" },
        "其他运行时" to providers.filter { it.text("status") != "ready" })
    for ((label, entries) in groups.filter { it.second.isNotEmpty() }) PhoneSection(label) {
        for ((index, runner) in entries.withIndex()) {
            if (index > 0) PanelDivider()
            val id = runner.text("id")
            val name = providerLabel(id, runner.string("name"))
            PhoneRow(name, value = providerStatus(runner), selected = id == current,
                leading = { RuntimeBadge(id, name) }, click = { choose(id) })
        }
    }
}

@Composable
internal fun RuntimePreferences(model: Workbench, details: (String) -> Unit) {
    val data = rememberResource(model, "api/providers")
    RecordList { RuntimeRows(data, choose = details) }
}

@Composable
internal fun RuntimeInfoPage(model: Workbench, id: String) {
    val data = rememberResource(model, "api/providers")
    val runner = data.data?.objects("providers")?.find { it.text("id") == id }
    val available = runner?.text("status") == "ready"
    val models = rememberResource(model, "api/providers/$id/models".takeIf { available })
    RecordList {
        ResourceFeedback(data)
        if (runner != null) {
            val name = providerLabel(id, runner.string("name"))
            PhoneCard {
                PhoneRow(name, detail = runner.string("version"), value = providerStatus(runner), leading = { RuntimeBadge(id, name) })
            }
        }
        if (available) ModelOverview(models)
        else if (runner != null) Text("请在 Mac 的「运行时」中连接或检查这个运行时。",
            color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
private fun ModelOverview(data: Resource) {
    val models = data.data?.objects("models").orEmpty()
    ResourceFeedback(data)
    if (data.data != null && models.isEmpty()) EmptyState("暂无模型", "")
    if (models.isNotEmpty()) PhoneSection("模型") {
        for ((index, model) in models.withIndex()) {
            if (index > 0) PanelDivider()
            PhoneRow(model.string("name") ?: model.text("id"),
                detail = model.text("id").takeIf { it != model.text("name") })
        }
    }
}

@Composable
internal fun RuntimePicker(workbench: Workbench, current: RuntimeChoice, close: () -> Unit, selected: (RuntimeChoice) -> Unit) {
    var provider by rememberSaveable { mutableStateOf<String?>(null) }
    var pickedModel by rememberSaveable { mutableStateOf<String?>(null) }
    val data = rememberResource(workbench, "api/providers")
    val runner = data.data?.objects("providers")?.find { it.text("id") == provider }
    val available = runner?.text("status") == "ready"
    val path = provider?.let { id -> if (available) "api/providers/$id/models" else null }
    val catalog = rememberResource(workbench, path)
    val offerings = catalog.data?.objects("models").orEmpty()
    val picked = offerings.find { it.text("id") == pickedModel }
    val back: (() -> Unit)? = when {
        pickedModel != null -> ({ pickedModel = null })
        provider != null -> ({ provider = null })
        else -> null
    }
    val title = when {
        pickedModel != null -> "推理强度"
        provider != null -> "选择模型"
        else -> "选择运行时"
    }
    PhoneOverlay(title, close, back) {
        key(provider, pickedModel) {
            RecordList {
                val id = provider
                when {
                    id == null -> RuntimeRows(data, current.provider) { provider = it }
                    runner == null -> ResourceFeedback(data)
                    !available -> {
                        val name = providerLabel(id, runner.string("name"))
                        PhoneCard {
                            PhoneRow(name, value = providerStatus(runner), leading = { RuntimeBadge(id, name) })
                        }
                        Text("请在 Mac 的「运行时」中连接或检查这个运行时。", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    pickedModel == null -> {
                        val name = providerLabel(id, runner.string("name"))
                        PhoneCard {
                            PhoneRow(name, leading = { RuntimeBadge(id, name) })
                        }
                        ResourceFeedback(catalog)
                        if (catalog.data != null && offerings.isEmpty()) EmptyState("暂无可选模型", "可在 Mac 上检查运行时的模型列表。")
                        if (offerings.isNotEmpty()) PhoneSection("可用模型") {
                            for ((index, model) in offerings.withIndex()) {
                                if (index > 0) PanelDivider()
                                val modelId = model.text("id")
                                PhoneRow(model.string("name") ?: modelId, detail = modelId.takeIf { it != model.text("name") },
                                    selected = current.provider == id && current.model == modelId, click = {
                                        if (model.strings("reasoningEfforts").isEmpty()) selected(RuntimeChoice(id, modelId))
                                        else pickedModel = modelId
                                    })
                            }
                        }
                    }
                    picked != null -> {
                        val modelId = picked.text("id")
                        val default = picked.string("defaultReasoningEffort")
                        PhoneSection(picked.string("name") ?: modelId) {
                            PhoneRow("使用默认设置", value = default?.let(::reasoningLabel),
                                selected = current.model == modelId && current.reasoning == null, click = {
                                    selected(RuntimeChoice(id, modelId))
                                })
                            for (effort in picked.strings("reasoningEfforts")) {
                                PanelDivider()
                                PhoneRow(reasoningLabel(effort), selected = current.model == modelId && current.reasoning == effort,
                                    click = { selected(RuntimeChoice(id, modelId, effort)) })
                            }
                        }
                    }
                    else -> ResourceFeedback(catalog)
                }
            }
        }
    }
}

@Composable
internal fun RuntimeSheet(model: Workbench, bot: Bot, close: () -> Unit) {
    val original = RuntimeChoice(bot.provider, bot.model, bot.reasoning)
    var choice by rememberSaveable(bot.id, stateSaver = RuntimeChoice.saver) { mutableStateOf(original) }
    var selecting by rememberSaveable { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var issue by remember { mutableStateOf<String?>(null) }
    if (selecting) RuntimePicker(model, choice, { selecting = false }) {
        choice = it
        selecting = false
    } else PhoneOverlay("运行时与模型", { if (!busy) close() }, fraction = .57f) {
        RecordList {
            PhoneCard {
                PhoneRow("运行时", value = providerLabel(choice.provider), enabled = !busy, click = { selecting = true })
                PanelDivider()
                PhoneRow("模型", value = choice.model.ifBlank { "选择模型" }, enabled = !busy, click = { selecting = true })
                if (choice.reasoning != null) {
                    PanelDivider()
                    PhoneRow("推理强度", value = choice.reasoning?.let(::reasoningLabel), enabled = !busy,
                        click = { selecting = true })
                }
            }
            issue?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            PhoneAction(if (busy) "正在应用…" else "应用更改", {
                busy = true
                issue = null
                model.mutate("api/agents/${bot.id}/provider", json("providerId" to choice.provider, "modelName" to choice.model,
                    "reasoningEffort" to choice.reasoning), method = "PATCH", done = { busy = false }, onError = { issue = it }) {
                    model.acceptBot(it)
                    close()
                }
            }, Modifier.fillMaxWidth(), enabled = !busy && !model.assistantRunning(bot.id) && choice != original && choice.model.isNotBlank())
        }
    }
}
