package dev.tanner.osmat.security

import java.nio.charset.StandardCharsets
import java.security.InvalidAlgorithmParameterException
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Pure AES-256-GCM envelope encryption, auth fingerprinting, and secret masking helpers
 * extracted from [SecureConfigStore] to keep each source file well under the 800-line ceiling.
 *
 * Author: Tanner
 */
internal object SecureConfigCrypto {
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val GCM_IV_BYTES = 12
    private const val GCM_TAG_BITS = 128
    private val secureRandom = SecureRandom()

    fun maskApiKey(key: String): String {
        val t = key.trim()
        return when {
            t.isEmpty() -> ""
            t.length <= 8 -> "••••"
            else -> "${t.take(4)}••••${t.takeLast(4)}"
        }
    }

    fun computeAgentHubAuthFingerprint(token: String, cookie: String): String {
        val cleanToken = token.replace("\r", "").replace("\n", "").trim()
        val cleanCookie = cookie.replace("\r", "").replace("\n", "").trim()
        if (cleanToken.isEmpty() && cleanCookie.isEmpty()) return ""
        val digest = MessageDigest.getInstance("SHA-256")
            .digest("$cleanToken\u0000$cleanCookie".toByteArray(StandardCharsets.UTF_8))
        return digest.take(8).joinToString("") { "%02x".format(it) }
    }

    fun generateJvmTestKey(): SecretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()

    fun encryptValue(plaintext: String, key: SecretKey, aad: String): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        fun initFallbackIv(): ByteArray = ByteArray(GCM_IV_BYTES).also {
            secureRandom.nextBytes(it)
            cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, it))
        }
        val iv = try {
            cipher.init(Cipher.ENCRYPT_MODE, key)
            cipher.iv?.takeIf { it.isNotEmpty() } ?: initFallbackIv()
        } catch (_: InvalidAlgorithmParameterException) {
            initFallbackIv()
        } catch (_: UnsupportedOperationException) {
            initFallbackIv()
        }
        cipher.updateAAD(aad.toByteArray(StandardCharsets.UTF_8))
        val ciphertext = cipher.doFinal(plaintext.toByteArray(StandardCharsets.UTF_8))
        val enc = Base64.getUrlEncoder().withoutPadding()
        return "v1:${enc.encodeToString(iv)}:${enc.encodeToString(ciphertext)}"
    }

    fun decryptValue(envelope: String, key: SecretKey, aad: String): String {
        val parts = envelope.split(':')
        require(parts.size == 3 && parts[0] == "v1") { "Malformed AES-GCM envelope" }
        val dec = Base64.getUrlDecoder()
        val iv = dec.decode(parts[1])
        val ciphertext = dec.decode(parts[2])
        require(iv.size == GCM_IV_BYTES && ciphertext.size >= GCM_TAG_BITS / 8) { "Malformed AES-GCM envelope" }
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
        cipher.updateAAD(aad.toByteArray(StandardCharsets.UTF_8))
        return String(cipher.doFinal(ciphertext), StandardCharsets.UTF_8)
    }
}
