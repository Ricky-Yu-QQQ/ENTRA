package dev.entra.entra_client

import android.content.Context
import android.util.Base64
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

internal class PairingInstallation(context: Context) {
    private val settings = context.getSharedPreferences("entra-pairing-identity", Context.MODE_PRIVATE)

    @Synchronized
    fun key(workspace: String): String {
        val secret = settings.getString("secret", null) ?: randomPairingSecret().also {
            check(settings.edit().putString("secret", it).commit())
        }
        val mac = Mac.getInstance("HmacSHA256").apply {
            init(SecretKeySpec(secret.encodeToByteArray(), "HmacSHA256"))
        }
        return base64Url(mac.doFinal(workspace.encodeToByteArray()))
    }

    fun previousTokenHash(workspace: String): String? = settings.getString("previous:$workspace", null)

    fun rememberRevocation(credentials: Credentials) {
        if (credentials.key.isBlank()) return
        // The revoked bearer itself is cleared. Its digest can only link a legacy row using a fresh QR.
        val digest = MessageDigest.getInstance("SHA-256").digest(credentials.token.encodeToByteArray()).toHexString()
        check(settings.edit().putString("previous:${credentials.key}", digest).commit())
    }

    fun paired(workspace: String) {
        settings.edit().remove("previous:$workspace").apply()
    }
}

internal fun base64Url(bytes: ByteArray): String =
    Base64.encodeToString(bytes, Base64.NO_WRAP or Base64.URL_SAFE or Base64.NO_PADDING)

internal fun randomPairingSecret(): String = base64Url(ByteArray(32).also(SecureRandom()::nextBytes))
