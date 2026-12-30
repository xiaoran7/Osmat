package dev.tanner.osmat.security

import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import java.security.InvalidAlgorithmParameterException
import java.security.KeyStore
import javax.crypto.AEADBadTagException
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import android.security.KeyStoreException as AndroidKeyStoreException

/**
 * Android Keystore AES-256-GCM master key lifecycle, concurrency-safe secret storage, and
 * single-retry coalesced recovery helper for [SecureConfigStore].
 *
 * Author: Tanner
 */
internal object AndroidMasterKeySupport {
    private const val ANDROID_KEYSTORE = "AndroidKeyStore"
    private val PERMANENT_KEY_ERRORS = setOf(
        AndroidKeyStoreException.ERROR_KEY_DOES_NOT_EXIST,
        AndroidKeyStoreException.ERROR_KEY_CORRUPTED,
    )

    internal class MasterKeyCache(
        private val loadExisting: () -> SecretKey?,
        private val deleteEntry: () -> Unit,
        private val generateNew: () -> SecretKey,
    ) {
        private val lock = Any()
        @Volatile private var cachedKey: SecretKey? = null

        fun getOrCreate(): SecretKey =
            cachedKey ?: synchronized(lock) {
                cachedKey ?: (loadExisting() ?: generateNew()).also { cachedKey = it }
            }

        fun resetAndRegenerate(): SecretKey = synchronized(lock) {
            cachedKey = null
            runCatching { deleteEntry() }
            generateNew().also { cachedKey = it }
        }
    }

    internal class SecretStorage(
        private val keyProvider: () -> SecretKey,
        private val keyResetter: (() -> SecretKey)?,
        private val reader: (String) -> String?,
        private val writer: (String, String?) -> Unit,
        private val clearStore: () -> Unit,
        private val encrypt: (String, String, SecretKey) -> String,
        private val decrypt: (String, String, SecretKey) -> String,
    ) {
        private val lock = Any()
        // Maps secret key -> (raw AES-GCM ciphertext envelope, decrypted plaintext) for zero-IPC cache hits.
        private val cache = HashMap<String, Pair<String, String>>(16)
        private var recoveryEpoch: Long = 0L

        fun put(key: String, plaintext: String) {
            val attemptEpoch = synchronized(lock) { recoveryEpoch }
            val firstSealed = try {
                encrypt(key, plaintext, keyProvider())
            } catch (error: Throwable) {
                if (keyResetter == null || !isRecoverableKeystoreException(error)) throw error
                recoverAndWrite(key, plaintext, attemptEpoch)
                return
            }
            synchronized(lock) {
                val sealed = if (recoveryEpoch == attemptEpoch) {
                    firstSealed
                } else {
                    encrypt(key, plaintext, keyProvider())
                }
                writer(key, sealed)
                cache[key] = sealed to plaintext
            }
        }

        fun get(key: String): String? {
            val (raw, attemptEpoch) = synchronized(lock) {
                val stored = reader(key)
                if (stored == null) {
                    cache.remove(key)
                    return null
                }
                cache[key]?.takeIf { it.first == stored }?.let { return it.second }
                stored to recoveryEpoch
            }
            val decrypted = try {
                decrypt(key, raw, keyProvider())
            } catch (_: AEADBadTagException) {
                evictIfUnchanged(key, raw)
                return null
            } catch (_: IllegalArgumentException) {
                evictIfUnchanged(key, raw)
                return null
            } catch (_: InvalidAlgorithmParameterException) {
                evictIfUnchanged(key, raw)
                return null
            } catch (error: Exception) {
                if (keyResetter != null && isRecoverableKeystoreException(error)) {
                    synchronized(lock) {
                        runCatching { recoverKeyLocked(attemptEpoch) }
                    }
                }
                return null
            }
            synchronized(lock) {
                if (reader(key) == raw) {
                    cache[key] = raw to decrypted
                }
            }
            return decrypted
        }

        /** [get] reports a transient decrypt failure as null; callers about to overwrite these keys must stop instead. */
        fun requireReadable(vararg keys: String) {
            for (key in keys) {
                check(get(key) != null || synchronized(lock) { reader(key) } == null) {
                    "Stored secret $key is temporarily unreadable"
                }
            }
        }

        fun remove(key: String) {
            synchronized(lock) {
                cache.remove(key)
                writer(key, null)
            }
        }

        private fun evictIfUnchanged(key: String, failedRaw: String) {
            synchronized(lock) {
                if (reader(key) == failedRaw) {
                    cache.remove(key)
                    writer(key, null)
                }
            }
        }

        private fun recoverKeyLocked(failedEpoch: Long): SecretKey? {
            if (recoveryEpoch != failedEpoch) return null
            val freshKey = keyResetter!!.invoke()
            cache.clear()
            clearStore()
            recoveryEpoch += 1
            return freshKey
        }

        private fun recoverAndWrite(key: String, plaintext: String, failedEpoch: Long) {
            synchronized(lock) {
                val activeKey = recoverKeyLocked(failedEpoch) ?: keyProvider()
                val sealed = encrypt(key, plaintext, activeKey)
                writer(key, sealed)
                cache[key] = sealed to plaintext
            }
        }
    }

    private val androidKeyCache = MasterKeyCache(
        loadExisting = ::loadExistingAndroidMasterKey,
        deleteEntry = ::deleteAndroidMasterKey,
        generateNew = ::generateAndroidMasterKey,
    )

    fun getOrCreateMasterKey(): SecretKey = androidKeyCache.getOrCreate()

    fun resetAndRegenerateMasterKey(): SecretKey = androidKeyCache.resetAndRegenerate()

    /**
     * Recovery wipes every stored secret, so only errors that prove the master key is permanently
     * unusable qualify. Generic Keystore/Provider errors may be transient and must propagate.
     */
    fun isRecoverableKeystoreException(error: Throwable): Boolean =
        generateSequence(error) { it.cause }.take(8).any {
            it is KeyPermanentlyInvalidatedException || isMissingOrCorruptKey(it)
        }

    private fun isMissingOrCorruptKey(error: Throwable): Boolean =
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            error is AndroidKeyStoreException &&
            error.numericErrorCode in PERMANENT_KEY_ERRORS

    private fun loadExistingAndroidMasterKey(): SecretKey? {
        val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        return (ks.getEntry(SecureConfigStore.MASTER_KEY_ALIAS, null) as? KeyStore.SecretKeyEntry)?.secretKey
    }

    private fun deleteAndroidMasterKey() {
        val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        if (ks.containsAlias(SecureConfigStore.MASTER_KEY_ALIAS)) {
            ks.deleteEntry(SecureConfigStore.MASTER_KEY_ALIAS)
        }
    }

    private fun generateAndroidMasterKey(): SecretKey =
        KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE).apply {
            init(
                KeyGenParameterSpec.Builder(
                    SecureConfigStore.MASTER_KEY_ALIAS,
                    KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
                )
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .build(),
            )
        }.generateKey()
}
