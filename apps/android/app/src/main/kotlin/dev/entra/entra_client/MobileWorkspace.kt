package dev.entra.entra_client

import java.io.IOException
import java.security.MessageDigest
import java.util.Base64
import kotlinx.coroutines.CancellationException
import okhttp3.HttpUrl
import org.json.JSONArray
import org.json.JSONObject

internal data class MobileHost(
    val id: String,
    val name: String,
    val key: String,
    val endpoint: HttpUrl?,
    val online: Boolean,
) {
    fun encode() = json("id" to id, "name" to name, "publicKey" to key, "endpoint" to endpoint?.toString())
}

internal data class MobileGateway(val candidate: Credentials, val connection: Connection, val directory: MobileWorkspace?)

internal suspend fun findWorkspaceGateway(
    credentials: Credentials,
    directory: MobileWorkspace?,
    connect: suspend (Credentials) -> MobileGateway,
): MobileGateway {
    val candidates = directory?.candidates(credentials).orEmpty().ifEmpty { listOf(credentials) }
    var failure: Exception? = null
    for (candidate in candidates) {
        try {
            return connect(candidate)
        } catch (error: Exception) {
            if (error is CancellationException || error is TailnetLogin) throw error
            // Revoke the local pairing only when every known gateway rejects the credential.
            if (failure == null || error !is ApiError || error.status != 401) failure = error
        }
    }
    throw failure ?: IOException("No workspace host is reachable")
}

internal data class MobileWorkspace(val id: String, val gateway: String, val hosts: List<MobileHost>) {
    fun encode() = json("workspaceId" to id, "hostId" to gateway, "hosts" to JSONArray(hosts.map(MobileHost::encode)))

    fun candidates(credentials: Credentials): List<Credentials> = hosts.sortedByDescending { it.id == gateway }.mapNotNull { host ->
        host.endpoint?.let { credentials.copy(host = it, key = host.key) }
    }.distinctBy { it.host to it.key }

    companion object {
        private val fingerprint = Regex("[a-f0-9]{64}")
        private val keyFormat = Regex("[A-Za-z0-9_-]{59}")

        fun decode(row: JSONObject): MobileWorkspace {
            val id = row.getString("workspaceId")
            val gateway = row.getString("hostId")
            require(fingerprint.matches(id) && fingerprint.matches(gateway))
            val hosts = row.objects("hosts").map { host ->
                val key = host.getString("publicKey")
                val hostId = host.getString("id")
                require(keyFormat.matches(key) && hostId == fingerprint(key))
                val address = host.string("endpoint")?.let(::endpoint)
                require(address == null || address.encodedPath == "/")
                MobileHost(hostId, host.getString("name"), key, address, host.optBoolean("online"))
            }
            require(hosts.any { it.id == gateway } && hosts.map(MobileHost::id).distinct().size == hosts.size)
            return MobileWorkspace(id, gateway, hosts)
        }

        private fun fingerprint(key: String): String = MessageDigest.getInstance("SHA-256")
            .digest(Base64.getUrlDecoder().decode(key)).joinToString("") { "%02x".format(it) }
    }
}
