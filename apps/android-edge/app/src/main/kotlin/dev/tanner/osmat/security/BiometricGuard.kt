package dev.tanner.osmat.security

import android.content.pm.PackageManager
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import dev.tanner.osmat.R
import java.nio.charset.StandardCharsets
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.ProviderException
import java.security.PublicKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.Base64

/**
 * Hardware-backed EC P-256 (`secp256r1`) per-action biometric approval gate.
 * Prefers StrongBox on Android 9+ (API 28+) and degrades cleanly to TEE when StrongBox
 * is absent or throws [StrongBoxUnavailableException].
 *
 * Author: Tanner
 */
class BiometricGuard {

    data class KeyProvisionResult(
        val alias: String,
        val strongBoxBacked: Boolean,
        val publicKeyDerBase64: String,
    )

    fun buildCanonicalChallenge(
        action: String,
        target: String,
        nonce: String,
        timestampMs: Long,
    ): ByteArray = Companion.buildCanonicalChallenge(action, target, nonce, timestampMs)

    fun authenticateAndSign(
        activity: FragmentActivity,
        challenge: ByteArray,
        onResult: (Result<String>) -> Unit,
    ) = Companion.authenticateAndSign(activity, challenge, onResult)

    companion object {
        const val KEYSTORE_ALIAS = "osmat.ec.p256.approval.v1"
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val EC_CURVE = "secp256r1"
        private const val SIGNATURE_ALGORITHM = "SHA256withECDSA"

        internal fun sanitizeChallengeField(raw: String): String =
            raw.replace("|", "").replace("\r", "").replace("\n", "").trim()

        fun buildCanonicalChallenge(
            action: String,
            target: String,
            nonce: String,
            timestampMs: Long,
        ): ByteArray {
            val cleanAction = sanitizeChallengeField(action)
            val cleanTarget = sanitizeChallengeField(target)
            val cleanNonce = sanitizeChallengeField(nonce)
            require(cleanAction.isNotEmpty()) { "action must not be blank" }
            require(cleanNonce.isNotEmpty()) { "nonce must not be blank" }
            val canonical = buildString(128) {
                append("osmat.approval.v1")
                append("|action=").append(cleanAction)
                append("|target=").append(cleanTarget)
                append("|nonce=").append(cleanNonce)
                append("|ts=").append(timestampMs)
            }
            return canonical.toByteArray(StandardCharsets.UTF_8)
        }

        @JvmStatic
        fun ensureHardwareKeyPair(hasStrongBoxFeature: Boolean = true): KeyProvisionResult {
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            val existingPub = (keyStore.getEntry(KEYSTORE_ALIAS, null) as? KeyStore.PrivateKeyEntry)
                ?.certificate?.publicKey
            if (existingPub != null) {
                return KeyProvisionResult(
                    alias = KEYSTORE_ALIAS,
                    strongBoxBacked = hasStrongBoxFeature && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P,
                    publicKeyDerBase64 = Base64.getUrlEncoder().withoutPadding().encodeToString(existingPub.encoded),
                )
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && hasStrongBoxFeature) {
                try {
                    val pub = generateEcKeyPair(useStrongBox = true)
                    return KeyProvisionResult(
                        alias = KEYSTORE_ALIAS,
                        strongBoxBacked = true,
                        publicKeyDerBase64 = Base64.getUrlEncoder().withoutPadding().encodeToString(pub.encoded),
                    )
                } catch (_: StrongBoxUnavailableException) {
                    // Clean hardware fallback to TEE below
                } catch (_: ProviderException) {
                    // Clean hardware fallback to TEE on devices reporting feature without EC P-256 support
                }
            }

            val teePub = generateEcKeyPair(useStrongBox = false)
            return KeyProvisionResult(
                alias = KEYSTORE_ALIAS,
                strongBoxBacked = false,
                publicKeyDerBase64 = Base64.getUrlEncoder().withoutPadding().encodeToString(teePub.encoded),
            )
        }

        private fun generateEcKeyPair(useStrongBox: Boolean): PublicKey {
            val generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, ANDROID_KEYSTORE)
            val specBuilder = KeyGenParameterSpec.Builder(
                KEYSTORE_ALIAS,
                KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY,
            )
                .setAlgorithmParameterSpec(ECGenParameterSpec(EC_CURVE))
                .setDigests(KeyProperties.DIGEST_SHA256)
                .setUserAuthenticationRequired(true)

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                specBuilder.setUserAuthenticationParameters(
                    0,
                    KeyProperties.AUTH_BIOMETRIC_STRONG,
                )
            } else {
                @Suppress("DEPRECATION")
                specBuilder.setUserAuthenticationValidityDurationSeconds(-1)
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                specBuilder.setIsStrongBoxBacked(useStrongBox)
            }

            generator.initialize(specBuilder.build())
            return generator.generateKeyPair().public
        }

        private fun deleteHardwareKeyPair() {
            runCatching {
                val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
                if (keyStore.containsAlias(KEYSTORE_ALIAS)) {
                    keyStore.deleteEntry(KEYSTORE_ALIAS)
                }
            }
        }

        private fun loadPrivateKey(activity: FragmentActivity): PrivateKey {
            val hasStrongBox = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P &&
                activity.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)
            ensureHardwareKeyPair(hasStrongBox)
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            val entry = keyStore.getEntry(KEYSTORE_ALIAS, null) as? KeyStore.PrivateKeyEntry
                ?: throw IllegalStateException("Missing hardware key entry $KEYSTORE_ALIAS")
            return entry.privateKey
        }

        fun authenticateAndSign(
            activity: FragmentActivity,
            challenge: ByteArray,
            onResult: (Result<String>) -> Unit,
        ) {
            val signature = try {
                Signature.getInstance(SIGNATURE_ALGORITHM).apply {
                    try {
                        initSign(loadPrivateKey(activity))
                    } catch (_: KeyPermanentlyInvalidatedException) {
                        deleteHardwareKeyPair()
                        initSign(loadPrivateKey(activity))
                    }
                }
            } catch (e: Exception) {
                onResult(Result.failure(e))
                return
            }

            val executor = ContextCompat.getMainExecutor(activity)
            val prompt = BiometricPrompt(
                activity,
                executor,
                object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                        try {
                            val unlockedSig = result.cryptoObject?.signature ?: signature
                            unlockedSig.update(challenge)
                            val derBytes = unlockedSig.sign()
                            val encoded = Base64.getUrlEncoder().withoutPadding().encodeToString(derBytes)
                            onResult(Result.success(encoded))
                        } catch (e: Exception) {
                            onResult(Result.failure(e))
                        }
                    }

                    override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                        onResult(Result.failure(SecurityException("Biometric error ($errorCode): $errString")))
                    }
                },
            )

            val promptInfo = BiometricPrompt.PromptInfo.Builder()
                .setTitle(activity.getString(R.string.biometric_prompt_title))
                .setSubtitle(activity.getString(R.string.biometric_prompt_subtitle))
                .setNegativeButtonText(activity.getString(R.string.biometric_prompt_cancel))
                .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
                .setConfirmationRequired(true)
                .build()

            prompt.authenticate(promptInfo, BiometricPrompt.CryptoObject(signature))
        }
    }
}
