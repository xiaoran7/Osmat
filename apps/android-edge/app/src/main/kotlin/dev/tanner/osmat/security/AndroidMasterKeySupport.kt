package dev.tanner.osmat.security

import android.content.SharedPreferences
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import java.io.IOException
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

    internal class SecretBatch internal constructor(
        private val readBase: (String) -> String?,
    ) {
        internal val staged = LinkedHashMap<String, String?>()

        fun get(key: String): String? =
            if (staged.containsKey(key)) staged[key] else readBase(key)

        fun put(key: String, plaintext: String) {
            staged[key] = plaintext
        }

        fun remove(key: String) {
            staged[key] = null
        }
    }

    internal class SecretStorage(
        private val keyProvider: () -> SecretKey,
        private val keyResetter: (() -> SecretKey)?,
        private val reader: (String) -> String?,
        private val batchWriter: (Map<String, String?>) -> Unit,
        private val clearStore: () -> Unit,
        private val encrypt: (String, String, SecretKey) -> String,
        private val decrypt: (String, String, SecretKey) -> String,
    ) {
        private val lock = Any()
        // Maps secret key -> (raw AES-GCM ciphertext envelope, decrypted plaintext) for zero-IPC cache hits.
        private val cache = HashMap<String, Pair<String, String>>(16)
        private var recoveryEpoch: Long = 0L

        fun put(key: String, plaintext: String) {
            commitStaged(mapOf(key to plaintext))
        }

        fun <T> commitBatch(block: (SecretBatch) -> T): T {
            val batch = SecretBatch(::get)
            val result = block(batch)
            if (batch.staged.isNotEmpty()) {
                commitStaged(batch.staged)
            }
            return result
        }

        private fun commitStaged(staged: Map<String, String?>) {
            val attemptEpoch = synchronized(lock) { recoveryEpoch }
            val firstSealed = try {
                sealBatch(staged)
            } catch (error: Throwable) {
                if (keyResetter == null || !isRecoverableKeystoreException(error)) throw error
                recoverAndWriteBatch(staged, attemptEpoch)
                return
            }
            synchronized(lock) {
                val sealed = if (recoveryEpoch == attemptEpoch) {
                    firstSealed
                } else {
                    sealBatch(staged)
                }
                batchWriter(sealed)
                applyToCacheLocked(staged, sealed)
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
                batchWriter(mapOf(key to null))
                cache.remove(key)
            }
        }

        private fun evictIfUnchanged(key: String, failedRaw: String) {
            synchronized(lock) {
                if (reader(key) == failedRaw) {
                    batchWriter(mapOf(key to null))
                    cache.remove(key)
                }
            }
        }

        private fun sealBatch(staged: Map<String, String?>, overrideKey: SecretKey? = null): LinkedHashMap<String, String?> {
            val sealed = LinkedHashMap<String, String?>(staged.size)
            for ((key, plaintext) in staged) {
                sealed[key] = plaintext?.let { encrypt(key, it, overrideKey ?: keyProvider()) }
            }
            return sealed
        }

        private fun applyToCacheLocked(staged: Map<String, String?>, sealed: Map<String, String?>) {
            for ((key, plaintext) in staged) {
                val ciphertext = sealed[key]
                if (plaintext == null || ciphertext == null) {
                    cache.remove(key)
                } else {
                    cache[key] = ciphertext to plaintext
                }
            }
        }

        private fun recoverKeyLocked(failedEpoch: Long): SecretKey? {
            if (recoveryEpoch != failedEpoch) return null
            val freshKey = keyResetter!!.invoke()
            clearStore()
            cache.clear()
            recoveryEpoch += 1
            return freshKey
        }

        private fun recoverAndWriteBatch(staged: Map<String, String?>, failedEpoch: Long) {
            synchronized(lock) {
                val activeKey = recoverKeyLocked(failedEpoch) ?: keyProvider()
                val sealed = sealBatch(staged, overrideKey = activeKey)
                batchWriter(sealed)
                applyToCacheLocked(staged, sealed)
            }
        }
    }

    fun commitPreferencesBatch(prefs: SharedPreferences, entries: Map<String, String?>) {
        if (entries.isEmpty()) return
        fun write(values: Map<String, String?>): Boolean {
            val editor = prefs.edit()
            for ((key, value) in values) {
                if (value == null) editor.remove(key) else editor.putString(key, value)
            }
            return editor.commit()
        }
        val previous = entries.keys.associateWith { prefs.getString(it, null) }
        if (write(entries)) return
        if (!write(previous)) {
            throw IOException("Secure preference write failed and rollback could not be confirmed")
        }
        throw IOException("Failed to commit secure preferences batch (${entries.size} keys)")
    }

    fun clearPreferences(prefs: SharedPreferences) {
        if (!prefs.edit().clear().commit()) {
            throw IOException("Failed to clear secure preferences")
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
