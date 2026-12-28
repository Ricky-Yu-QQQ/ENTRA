package dev.entra.entra_client

import android.content.Context
import android.os.Build
import android.util.Base64
import java.io.EOFException
import java.io.IOException
import java.net.ConnectException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.Socket
import java.net.SocketAddress
import java.net.SocketTimeoutException
import java.net.URI
import java.net.UnknownHostException
import java.time.Instant
import java.util.concurrent.TimeUnit
import javax.net.SocketFactory
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import org.json.JSONObject

internal class ApiError(val status: Int, message: String) : IOException(message)
internal class TailnetLogin(val url: HttpUrl) : IOException("请登录 Tailscale 后重新连接工作区")

internal data class PairedWorkspace(val credentials: Credentials, val connection: Connection)
internal data class MediaProbeResult(val totalSize: Long, val mimeType: String?, val supportsRanges: Boolean)
internal data class WebReaderHttpResult(val status: Int, val body: String)

private val contentRangeTotalRegex = Regex("^bytes\\s+(?:\\*|\\d+-\\d+)/(\\d+)$", RegexOption.IGNORE_CASE)

internal fun parseContentRangeTotal(header: String?): Long? {
    val value = header?.trim() ?: return null
    val match = contentRangeTotalRegex.matchEntire(value) ?: return null
    return match.groupValues[1].toLongOrNull()?.takeIf { it >= 0L }
}

internal suspend fun Call.awaitCancellable(): Response = suspendCancellableCoroutine { cont ->
    cont.invokeOnCancellation {
        runCatching { cancel() }
    }
    enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) {
            if (cont.isActive) cont.resumeWithException(e)
        }

        @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
        override fun onResponse(call: Call, response: Response) {
            if (cont.isActive) {
                cont.resume(response) { response.close() }
            } else {
                response.close()
            }
        }
    })
}

private fun HttpUrl.isLocal() = host in setOf("127.0.0.1", "localhost", "::1", "10.0.2.2")

internal fun endpoint(input: String): HttpUrl {
    val value = input.trim()
    val explicit = "://" in value
    val parsed = (if (explicit) value else "http://$value").toHttpUrlOrNull()
    require(parsed != null && parsed.username.isEmpty() && parsed.password.isEmpty() &&
        parsed.query == null && parsed.fragment == null) { "请输入有效的 Tailnet 地址" }
    val uri = runCatching { URI(if (explicit) value else "http://$value") }.getOrNull()
    require(uri != null) { "请输入有效的 Tailnet 地址" }
    return if (!explicit && uri.port == -1) parsed.newBuilder().port(3192).build() else parsed
}

internal data class Credentials(val host: HttpUrl, val token: String, val key: String, val deviceId: String?) {
    fun encode() = json(
        "baseUrl" to host.toString(), "tailnetEndpoint" to host.toString(),
        "deviceToken" to token, "serverPubKey" to key, "deviceId" to deviceId,
    ).toString()

    companion object {
        fun decode(raw: String): Credentials {
            val row = JSONObject(raw)
            return Credentials(endpoint(row.getString("tailnetEndpoint")),
                row.getString("deviceToken").also { require(it.isNotBlank()) },
                row.text("serverPubKey"), row.string("deviceId"))
        }
    }
}

internal class Daemon(private val context: Context) {
    private val tailnet = TailnetSession()
    private val installation = PairingInstallation(context)
    private val baseClient = OkHttpClient.Builder()
        .proxy(Proxy.NO_PROXY).followRedirects(false).followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .connectTimeout(8, TimeUnit.SECONDS).readTimeout(20, TimeUnit.SECONDS)
        .pingInterval(25, TimeUnit.SECONDS).build()

    suspend fun restore(): Credentials? = withContext(Dispatchers.IO) {
        DeviceCredentialsFile.read(context)?.let(Credentials::decode)
    }

    suspend fun unlink(credentials: Credentials, connection: Connection?, revoked: Boolean) = withContext(Dispatchers.IO) {
        if (!revoked) {
            try {
                (connection ?: route(credentials.host, credentials.token)).call("api/devices/current", method = "DELETE")
            } catch (error: ApiError) {
                if (error.status == 403 || error.status == 404) {
                    throw IllegalArgumentException("请更新 Mac 工作台，或在 Mac 上撤销本机授权")
                }
                if (error.status != 401) throw error
            }
        }
        installation.rememberRevocation(credentials)
        DeviceCredentialsFile.clear(context)
        tailnet.stopProxy()
    }

    fun close() = tailnet.dispose()

    suspend fun connect(credentials: Credentials, verify: Boolean): Connection = withContext(Dispatchers.IO) {
        val connection = route(credentials.host, null)
        if (verify) connection.probe().verifyIdentity(credentials.key)
        connection.withToken(credentials.token)
    }

    suspend fun pair(request: PairingRequest, update: (PairingProgress) -> Unit): PairedWorkspace {
        if (!request.host.isLocal()) waitForTailnet(request, status = {
            withContext(Dispatchers.IO) { tailnetStatus() }
        }, update = update)
        request.checkExpiry()
        update(PairingProgress.Verifying)
        val (connection, workspaceKey) = verifiedPairingRoute(request)
        request.checkExpiry()
        update(PairingProgress.Redeeming)
        // Once redemption starts, keep the successful token even if the UI is closed.
        return withContext(NonCancellable + Dispatchers.IO) {
            val body = json(
                "pairCode" to request.code, "name" to ("Android · " + Build.MODEL).take(256), "platform" to "android",
                "pairingKey" to installation.key(workspaceKey),
            )
            installation.previousTokenHash(workspaceKey)?.let { body.put("previousTokenHash", it) }
            val result = connection.call("api/pairing/redeem", body)
            val resultKey = result.string("serverPubKey")
            require(resultKey == null || workspaceKey == resultKey) {
                "服务器密钥与二维码不一致"
            }
            val credentials = Credentials(request.host, result.getString("deviceToken").also { require(it.isNotBlank()) },
                workspaceKey, result.optJSONObject("device")?.string("id"))
            DeviceCredentialsFile.write(context, credentials.encode())
            installation.paired(workspaceKey)
            PairedWorkspace(credentials, connection.withToken(credentials.token))
        }
    }

    private suspend fun verifiedPairingRoute(request: PairingRequest): Pair<Connection, String> {
        // A peer's route may take a moment to become reachable after the local node signs in.
        val deadline = Instant.now().plusSeconds(16)
        while (true) {
            request.checkExpiry()
            try {
                return withContext(Dispatchers.IO) {
                    val connection = route(request.host, null)
                    connection to connection.verifyIdentity(request.serverKey)
                }
            } catch (error: IOException) {
                val transient = when (error) {
                    is ConnectException, is SocketTimeoutException, is UnknownHostException, is EOFException -> true
                    is ApiError -> error.status in 502..504
                    else -> false
                }
                if (request.host.isLocal() || !transient || !Instant.now().isBefore(deadline)) throw error
            }
            delay(800)
        }
    }

    private fun tailnetStatus() = tailnetCall { TailnetStatus.decode(tailnet.status(context)) }

    private inline fun <T> tailnetCall(action: () -> T): T = try {
        action()
    } catch (error: LinkageError) {
        (context.applicationContext as EntraApplication).startupDiagnostics.record("Tailscale native library", error)
        throw IOException("内置 Tailscale 无法启动", error)
    }

    private fun route(host: HttpUrl, token: String?): Connection {
        if (host.isLocal()) return Connection(host, token, baseClient)
        val initial = tailnetStatus()
        if (initial.state != "Running" && initial.loginUrl != null) throw TailnetLogin(initial.loginUrl)
        val port = try {
            tailnetCall { tailnet.startProxy(context, host.host, host.port) }.also { require(it in 1..65535) }
        } catch (error: Exception) {
            val current = runCatching { tailnetStatus() }.getOrDefault(initial)
            val login = current.loginUrl
            if (current.state != "Running" && login != null) throw TailnetLogin(login)
            throw error
        }
        if (!host.isHttps) return Connection(host.newBuilder().host("127.0.0.1").port(port).build(), token, baseClient)

        // Connect the raw socket to tsnet, leaving the URL, SNI and trust checks on the real host.
        val loopback = InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1))
        val loopbackDns = object : Dns {
            override fun lookup(hostname: String) = listOf(loopback)
        }
        val transport = baseClient.newBuilder().connectionPool(okhttp3.ConnectionPool())
            .dns(loopbackDns).socketFactory(ProxySocketFactory(InetSocketAddress(loopback, port))).build()
        return Connection(host, token, transport)
    }
}

private class ProxySocketFactory(private val target: InetSocketAddress) : SocketFactory() {
    override fun createSocket(): Socket = object : Socket() {
        override fun connect(endpoint: SocketAddress?, timeout: Int) = super.connect(target, timeout)
    }
    override fun createSocket(host: String, port: Int) = createSocket().apply { connect(target) }
    override fun createSocket(host: InetAddress, port: Int) = createSocket().apply { connect(target) }
    override fun createSocket(host: String, port: Int, local: InetAddress, localPort: Int) =
        createSocket().apply { bind(InetSocketAddress(local, localPort)); connect(target) }
    override fun createSocket(host: InetAddress, port: Int, local: InetAddress, localPort: Int) =
        createSocket().apply { bind(InetSocketAddress(local, localPort)); connect(target) }
}

internal class Connection(
    private val host: HttpUrl,
    private val token: String?,
    private val client: OkHttpClient,
) {
    // Recover stale pooled sockets for reads. Mutations retain a single attempt.
    private val readClient = client.newBuilder().retryOnConnectionFailure(true).build()

    private fun request(path: String, query: Map<String, String> = emptyMap()): Request.Builder {
        val cleanPath = path.trimStart('/')
        val url = host.newBuilder().apply {
            encodedPath(host.encodedPath.trimEnd('/') + "/")
            if (cleanPath.isNotEmpty()) cleanPath.split('/').forEach(::addPathSegment)
            query.forEach(::addQueryParameter)
        }.build()
        return Request.Builder().url(url).apply { token?.let { header("Authorization", "Bearer $it") } }
    }

    private var protocol: Int? = null

    @Synchronized private fun submissionProtocol(): Int {
        protocol?.let { return it }
        for (native in listOf(true, false)) {
            val caps = try {
                call(if (native) "api/runtime/capabilities" else "api/execution/capabilities")
            } catch (error: ApiError) {
                if (error.status != 404) throw error
                continue
            }
            val supported = if (native) caps.opt("schemaVersion") == 41 && caps.opt("privateSubmission") == true
                else caps.opt("version") == 2 && caps.opt("turns") == true && caps.opt("completeResults") == true
            if (!supported || (caps.opt("messageUnits") as? Int ?: 0) < 8000)
                throw ApiError(426, "执行协议不兼容，请更新工作台后重试")
            return (if (native) 41 else 2).also { protocol = it }
        }
        protocol = 0
        return 0
    }

    fun call(path: String, body: JSONObject? = null, query: Map<String, String> = emptyMap(), method: String? = null): JSONObject {
        val prompt = body != null && path.matches(Regex("api/conversations/[^/]+/prompt"))
        val version = if (prompt) submissionProtocol() else 0
        val native = version == 41
        if (version != 0 && body?.optString("runId").isNullOrBlank())
            throw ApiError(426, "缺少请求标识")
        val request = request(path, query).apply {
            if (prompt && version != 0 && !native) header("X-Entra-Execution", "2")
            if (body != null || method != null) method(method ?: "POST", body?.toString()?.toRequestBody("application/json".toMediaType()))
        }.build()
        val transport = if (request.method == "GET") readClient else client
        return transport.newCall(request).execute().use { response ->
            val raw = response.body?.string().orEmpty()
            if (!response.isSuccessful) {
                val detail = runCatching { JSONObject(raw).string("message") ?: JSONObject(raw).string("error") }.getOrNull()
                throw ApiError(response.code, detail ?: "请求失败（${response.code}）")
            }
            if (version != 0) {
                val receipt = runCatching { JSONObject(raw) }.getOrNull()
                if (native) {
                    val id = body?.getString("runId")
                    val direct = receipt?.opt("runId") == id && runCatching {
                        java.util.UUID.fromString(receipt!!.getString("taskId"))
                    }.isSuccess
                    val external = receipt?.optJSONObject("message")?.opt("id") == id
                    val followUp = body?.optBoolean("allowFollowUp") == true &&
                        receipt?.optString("delivery") in listOf("queued","steered","unconfirmed") &&
                        !receipt?.optString("taskId").isNullOrBlank()
                    if (response.code != 202 || receipt == null || !(direct ||
                            (receipt.opt("requestId") == id && (external || followUp)))) {
                        throw ApiError(502, "未确认发送结果，请先刷新会话核对，避免重复发送")
                    }
                } else if (response.code != 202 || receipt == null || receipt.opt("requestId") != body?.opt("runId") ||
                    runCatching { java.util.UUID.fromString(receipt.getString("turnId")) }.isFailure) {
                    throw ApiError(502, "未确认发送结果，请先刷新会话核对，避免重复发送")
                }
                receipt
            } else if (raw.isBlank()) JSONObject() else JSONObject(raw)
        }
    }

    fun readImage(id: String, maxSide: Int) =
        readClient.newCall(request("api/artifacts/$id").build()).execute().use { response ->
            if (!response.isSuccessful) throw ApiError(response.code, "无法预览图片")
            response.body?.source()?.let { source ->
                if (source.request(8L * 1024 * 1024 + 1)) null else decodeAttachment(source.readByteArray(), maxSide)
            }
        }

    fun readArtifactBytes(id: String, maxBytes: Long = 8L * 1024 * 1024): ByteArray? =
        readClient.newCall(request("api/artifacts/$id").build()).execute().use { response ->
            if (!response.isSuccessful) throw ApiError(response.code, "无法读取文件内容（${response.code}）")
            response.body?.source()?.let { source ->
                if (source.request(maxBytes + 1)) null else source.readByteArray()
            }
        }

    fun readMessageFile(messageId: String, url: String): JSONObject =
        call("api/message-files", json("messageId" to messageId, "url" to url, "inline" to false))

    suspend fun readImageCancellable(id: String, maxSide: Int) =
        readClient.newCall(request("api/artifacts/$id").build()).awaitCancellable().use { response ->
            if (!response.isSuccessful) throw ApiError(response.code, "无法预览图片")
            response.body?.source()?.let { source ->
                if (source.request(8L * 1024 * 1024 + 1)) null else decodeAttachment(source.readByteArray(), maxSide)
            }
        }

    suspend fun readPathBytesCancellable(path: String, maxBytes: Long = 8L * 1024 * 1024): ByteArray? =
        readClient.newCall(request(path).build()).awaitCancellable().use { response ->
            if (!response.isSuccessful) {
                val raw = response.body?.string().orEmpty()
                val detail = runCatching { JSONObject(raw).string("message") ?: JSONObject(raw).string("error") }.getOrNull()
                throw ApiError(response.code, detail ?: "无法读取文件内容（${response.code}）")
            }
            response.body?.source()?.let { source ->
                if (source.request(maxBytes + 1)) null else source.readByteArray()
            }
        }

    suspend fun streamPathToFile(path: String, output: java.io.OutputStream): Long =
        readClient.newCall(request(path).build()).awaitCancellable().use { response ->
            if (!response.isSuccessful) throw ApiError(response.code, "附件下载失败（${response.code}）")
            val body = response.body ?: throw IOException("附件为空")
            body.byteStream().use { input -> input.copyTo(output) }
        }

    suspend fun probePath(path: String): MediaProbeResult {
        val headRequest = request(path).head().build()
        val headResult = readClient.newCall(headRequest).awaitCancellable().use { response ->
            if (!response.isSuccessful) {
                val detail = if (response.code == 404) "文件不存在" else "无法访问媒体资源（${response.code}）"
                throw ApiError(response.code, detail)
            }
            val length = response.header("Content-Length")?.trim()?.toLongOrNull()?.takeIf { it >= 0L }
            val mime = response.header("Content-Type")?.substringBefore(';')?.trim()?.takeIf(String::isNotBlank)
            val supportsRanges = response.header("Accept-Ranges")?.contains("bytes", ignoreCase = true) == true
            if (length != null) MediaProbeResult(length, mime, supportsRanges) else null
        }
        if (headResult != null) return headResult

        val rangeRequest = request(path).header("Range", "bytes=0-0").build()
        return readClient.newCall(rangeRequest).awaitCancellable().use { response ->
            if (response.code != 200 && response.code != 206) {
                throw ApiError(response.code, "无法探测媒体大小（${response.code}）")
            }
            val mime = response.header("Content-Type")?.substringBefore(';')?.trim()?.takeIf(String::isNotBlank)
            val supportsRanges = response.code == 206 ||
                response.header("Accept-Ranges")?.contains("bytes", ignoreCase = true) == true
            val total = if (response.code == 206) {
                parseContentRangeTotal(response.header("Content-Range"))
            } else {
                response.header("Content-Length")?.trim()?.toLongOrNull()?.takeIf { it >= 0L }
            } ?: throw ApiError(502, "服务端未返回媒体大小")
            MediaProbeResult(total, mime, supportsRanges)
        }
    }

    fun openRangeCall(path: String, start: Long, endInclusive: Long): Call =
        readClient.newCall(request(path).header("Range", "bytes=$start-$endInclusive").build())

    suspend fun readMessageFileCancellable(messageId: String, url: String): JSONObject {
        val body = json("messageId" to messageId, "url" to url, "inline" to false)
        val req = request("api/message-files")
            .post(body.toString().toRequestBody("application/json".toMediaType()))
            .build()
        return client.newCall(req).awaitCancellable().use { response ->
            val raw = response.body?.string().orEmpty()
            if (!response.isSuccessful) {
                val detail = runCatching { JSONObject(raw).string("message") ?: JSONObject(raw).string("error") }.getOrNull()
                throw ApiError(response.code, detail ?: "请求失败（${response.code}）")
            }
            if (raw.isBlank()) JSONObject() else JSONObject(raw)
        }
    }

    suspend fun openMessageFileStreamCancellable(messageId: String, url: String): JSONObject {
        val body = json("messageId" to messageId, "url" to url)
        val req = request("api/message-files/streams")
            .post(body.toString().toRequestBody("application/json".toMediaType()))
            .build()
        return client.newCall(req).awaitCancellable().use { response ->
            val raw = response.body?.string().orEmpty()
            if (!response.isSuccessful) {
                val detail = runCatching { JSONObject(raw).string("message") ?: JSONObject(raw).string("error") }.getOrNull()
                throw ApiError(response.code, detail ?: "请求失败（${response.code}）")
            }
            if (raw.isBlank()) JSONObject() else JSONObject(raw)
        }
    }

    fun closeMessageFileStreamAsync(streamId: String) {
        val cleanId = streamId.trim()
        if (cleanId.isEmpty()) return
        val req = request("api/message-files/streams/$cleanId").delete().build()
        client.newCall(req).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) = Unit
            override fun onResponse(call: Call, response: Response) { response.close() }
        })
    }

    suspend fun readWebPageCancellable(url: String): WebReaderHttpResult {
        val readerClient = client.newBuilder()
            .readTimeout(25, TimeUnit.SECONDS)
            .callTimeout(30, TimeUnit.SECONDS)
            .build()
        val req = request("api/web-reader")
            .post(json("url" to url).toString().toRequestBody("application/json".toMediaType()))
            .build()
        return readerClient.newCall(req).awaitCancellable().use { response ->
            WebReaderHttpResult(response.code, response.body?.string().orEmpty())
        }
    }

    fun artifact(id: String, output: java.io.OutputStream) {
        readClient.newCall(request("api/artifacts/$id").build()).execute().use { response ->
            if (!response.isSuccessful) throw ApiError(response.code, "附件下载失败（${response.code}）")
            response.body?.byteStream()?.use { it.copyTo(output) } ?: throw IOException("附件为空")
        }
    }

    fun updateDownload(path: String): okhttp3.Call = readClient.newCall(request(path).build())

    fun withToken(token: String) = Connection(host, token, client)

    fun probe() = Connection(host, token, client.newBuilder().callTimeout(4, TimeUnit.SECONDS).build())

    fun quota(providerId: String): JSONObject {
        val quotaClient = readClient.newBuilder().readTimeout(45, TimeUnit.SECONDS).callTimeout(48, TimeUnit.SECONDS).build()
        val request = request("api/providers/$providerId/quota").build()
        return quotaClient.newCall(request).execute().use { response ->
            val raw = response.body?.string().orEmpty()
            if (!response.isSuccessful) {
                val detail = runCatching { JSONObject(raw).string("message") ?: JSONObject(raw).string("error") }.getOrNull()
                throw ApiError(response.code, detail ?: "请求失败（${response.code}）")
            }
            if (raw.isBlank()) JSONObject() else JSONObject(raw)
        }
    }

    fun events(id: String, query: Map<String, String>): JSONObject =
        call("api/workspace/hosts/$id/events", query = query)

    fun socket(cursor: JournalCursor, listener: WebSocketListener): WebSocket =
        client.newWebSocket(request("ws", cursor.query()).build(), listener)

    fun verifyIdentity(expected: String?): String {
        val nonce = randomPairingSecret()
        val proof = call("api/pairing/identity", query = mapOf("nonce" to nonce))
        require(proof.string("nonce") == nonce) { "服务器配对签名验证失败" }
        val reported = proof.getString("serverPubKey")
        val prefix = byteArrayOf(0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0)
        fun rawKey(encoded: String): ByteArray {
            val key = Base64.decode(encoded, Base64.URL_SAFE)
            if (key.size == 32) return key
            require(key.size == 44 && key.copyOfRange(0, 12).contentEquals(prefix)) { "二维码的服务器密钥无效" }
            return key.copyOfRange(12, 44)
        }
        val publicKey = rawKey(reported)
        require(expected == null || rawKey(expected).contentEquals(publicKey)) { "服务器密钥与二维码不一致" }
        val message = "entra-pair-v1:$nonce".encodeToByteArray()
        val signature = Base64.decode(proof.getString("signature"), Base64.URL_SAFE)
        val verifier = Ed25519Signer().apply {
            init(false, Ed25519PublicKeyParameters(publicKey, 0))
            update(message, 0, message.size)
        }
        require(signature.size == 64 && verifier.verifySignature(signature)) { "服务器配对签名验证失败" }
        return base64Url(prefix + publicKey)
    }
}
