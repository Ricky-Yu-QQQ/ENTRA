package dev.entra.entra_client

import java.io.IOException
import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONObject

private val pairCodePattern = Regex("[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]")
private const val manualPairingSeconds = 300L
private const val tailnetStartupSeconds = 25L
internal class TailnetNotReady : IOException("Tailscale 暂未就绪，请检查网络后重试")

internal class PairingRequest private constructor(
    val host: HttpUrl,
    val code: String,
    val serverKey: String?,
    val expiresAt: Instant,
) {
    fun checkExpiry(now: Instant = Instant.now()) {
        require(expiresAt.isAfter(now)) { "配对码已过期，请在桌面端生成新的二维码" }
    }

    companion object {
        fun parse(input: String, address: String, now: Instant = Instant.now()): PairingRequest {
            val value = input.trim()
            require(value.length <= 4096) { "配对信息太长，请重新扫描桌面端二维码" }
            val qr = if (value.startsWith("{")) {
                runCatching { JSONObject(value) }.getOrElse {
                    throw IllegalArgumentException("无法识别配对二维码")
                }
            } else null
            val code = if (qr == null) value else qr.text("pairCode")
            require(pairCodePattern.matches(code)) { "配对码格式无效，请重新扫描桌面端二维码" }
            if (qr == null) return PairingRequest(endpoint(address), code, null, now.plusSeconds(manualPairingSeconds))

            require(qr.opt("version") == 1) { "此版本的配对二维码暂不支持" }
            val expiry = runCatching { Instant.parse(qr.text("expiresAt")) }.getOrNull()
                ?: throw IllegalArgumentException("配对二维码缺少有效期")
            val key = qr.text("serverPubKey")
            require(key.length in 43..64 && key.all { it.isLetterOrDigit() || it == '_' || it == '-' }) {
                "配对二维码缺少有效的工作区公钥"
            }
            return PairingRequest(endpoint(qr.text("tailnetEndpoint")), code, key, expiry).also { it.checkExpiry(now) }
        }
    }
}

internal data class TailnetStatus(val state: String, val loginUrl: HttpUrl?) {
    companion object {
        fun decode(raw: String): TailnetStatus {
            val status = JSONObject(raw)
            val login = status.string("loginUrl") ?: status.string("login")
            return TailnetStatus(status.text("state"), login?.let(::tailscaleLoginUrl))
        }
    }
}

internal fun tailscaleLoginUrl(value: String): HttpUrl? = value.toHttpUrlOrNull()?.takeIf {
    it.isHttps && it.host == "login.tailscale.com" && it.port == 443 && it.username.isEmpty() &&
        it.password.isEmpty() && it.query == null && it.fragment == null &&
        Regex("/a/[A-Za-z0-9_-]+").matches(it.encodedPath)
}

internal sealed interface PairingProgress {
    data object Starting : PairingProgress
    data class Login(val url: HttpUrl) : PairingProgress
    data object Approval : PairingProgress
    data object Verifying : PairingProgress
    data object Redeeming : PairingProgress
}

// Status is independent of the browser task. Poll through browser focus changes until
// the same QR expires, then verify and redeem it once in the original pairing job.
internal suspend fun waitForTailnet(
    request: PairingRequest,
    status: suspend () -> TailnetStatus,
    update: (PairingProgress) -> Unit,
    now: () -> Instant = Instant::now,
    pause: suspend (Long) -> Unit = { delay(it) },
) {
    val startupDeadline = now().plusSeconds(tailnetStartupSeconds)
    var progress: PairingProgress = PairingProgress.Starting
    var waitingForApprovalOrLogin = false
    while (true) {
        request.checkExpiry(now())
        val current = try {
            status()
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            // The embedded node can briefly lose its status endpoint during a network change.
            null
        }
        request.checkExpiry(now())
        if (current?.state == "Running") return
        val next = when {
            current?.state == "NeedsMachineAuth" -> PairingProgress.Approval
            current?.loginUrl != null -> PairingProgress.Login(current.loginUrl)
            else -> progress
        }
        if (next != progress) {
            progress = next
            waitingForApprovalOrLogin = true
            update(next)
        }
        if (!waitingForApprovalOrLogin && !now().isBefore(startupDeadline)) {
            throw TailnetNotReady()
        }
        pause(1000)
    }
}
