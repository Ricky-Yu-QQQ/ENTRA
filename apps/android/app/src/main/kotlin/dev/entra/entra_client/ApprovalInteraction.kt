package dev.entra.entra_client

import java.net.URI
import org.json.JSONArray
import org.json.JSONObject

internal data class ApprovalOption(val value: String, val label: String, val description: String?)

internal data class ApprovalField(
    val id: String,
    val label: String,
    val description: String?,
    val kind: String,
    val choices: List<ApprovalOption>,
    val allowOther: Boolean,
    val secret: Boolean,
    val defaultValue: Any?,
) {
    companion object {
        fun from(row: JSONObject): ApprovalField? {
            val id = row.string("id") ?: return null
            val kind = row.text("kind")
            if (kind !in setOf("text", "integer", "number", "boolean", "choice", "choices")) return null
            val choices = row.objects("options").mapNotNull { option ->
                val value = option.string("value") ?: return@mapNotNull null
                ApprovalOption(value, option.string("label") ?: value, option.string("description"))
            }
            val defaultValue = when (val value = row.opt("defaultValue")) {
                is JSONArray -> row.strings("defaultValue")
                is Boolean, is Number, is String -> value
                else -> null
            }
            return ApprovalField(id, row.string("label") ?: id, row.string("description"), kind, choices,
                row.optBoolean("allowOther"), row.optBoolean("secret"), defaultValue)
        }
    }
}

internal sealed interface ApprovalInteraction {
    data class Form(val fields: List<ApprovalField>) : ApprovalInteraction
    data class Login(val url: URI) : ApprovalInteraction
    data class Blocked(val reason: String) : ApprovalInteraction

    companion object {
        fun from(row: JSONObject): ApprovalInteraction = when (row.text("type")) {
            "form" -> {
                val entries = row.objects("fields")
                val fields = entries.mapNotNull(ApprovalField::from)
                if (entries.size == fields.size && row.optJSONArray("fields") != null) Form(fields)
                else Blocked("当前版本无法显示此表单")
            }
            "url" -> {
                val uri = runCatching { URI(row.text("url")) }.getOrNull()
                val host = uri?.host?.lowercase()
                val scheme = uri?.scheme?.lowercase()
                if (uri != null && host != null && uri.rawUserInfo == null &&
                    (scheme == "https" || (scheme == "http" && host in setOf("localhost", "127.0.0.1", "[::1]")))) Login(uri)
                else Blocked("登录地址无效")
            }
            "blocked" -> Blocked(row.text("reason"))
            else -> Blocked("当前版本无法处理此请求")
        }
    }
}
