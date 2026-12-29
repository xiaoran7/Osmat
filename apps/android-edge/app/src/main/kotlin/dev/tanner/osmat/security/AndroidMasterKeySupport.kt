package dev.tanner.osmat.security

import android.content.SharedPreferences
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import java.io.IOException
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
        private val batchWriter: (Map<String, String?>) -> Unit,
        private val clearStore: () -> Unit,
        private val encrypt: (String, String, SecretKey) -> String,
        private val decrypt: (String, String, SecretKey) -> String,
    ) {
        internal class BatchScope internal constructor(
            private val backingGet: (String) -> String?,
        ) {
            internal val staged = LinkedHashMap<String, String?>()

            fun get(key: String): String? =
                if (staged.containsKey(key)) staged[key] else backingGet(key)

            fun put(key: String, plaintext: String) {
                staged[key] = plaintext
            }

            fun remove(key: String) {
                staged[key] = null
            }
        }

        private val lock = Any()
        // Maps secret key -> (raw AES-GCM ciphertext envelope, decrypted plaintext) for zero-IPC cache hits.
        private val cache = HashMap<String, Pair<String, String>>(16)
        private var recoveryEpoch: Long = 0L

        fun put(key: String, plaintext: String) {
            flushBatch(mapOf(key to plaintext))
        }

        fun <T> commitBatch(block: BatchScope.() -> T): T {
            val scope = BatchScope(::get)
            val result = scope.block()
            if (scope.staged.isNotEmpty()) {
                flushBatch(scope.staged)
            }
            return result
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
            flushBatch(mapOf(key to null))
        }

        private fun flushBatch(entries: Map<String, String?>) {
            if (entries.isEmpty()) return
            if (entries.values.none { it != null }) {
                synchronized(lock) {
                    writeAndCacheLocked(entries, entries)
                }
                return
            }
            val attemptEpoch = synchronized(lock) { recoveryEpoch }
            val firstSealed = try {
                encryptBatch(entries, keyProvider)
            } catch (error: Throwable) {
                if (keyResetter == null || !isRecoverableKeystoreException(error)) throw error
                recoverAndWriteBatch(entries, attemptEpoch)
                return
            }
            synchronized(lock) {
                val sealed = if (recoveryEpoch == attemptEpoch) {
                    firstSealed
                } else {
                    val activeKey = keyProvider()
                    encryptBatch(entries) { activeKey }
                }
                writeAndCacheLocked(entries, sealed)
            }
        }

        private fun encryptBatch(
            entries: Map<String, String?>,
            provideKey: () -> SecretKey,
        ): LinkedHashMap<String, String?> {
            val sealed = LinkedHashMap<String, String?>(entries.size)
            for ((k, plain) in entries) {
                sealed[k] = if (plain == null) null else encrypt(k, plain, provideKey())
            }
            return sealed
        }

        private fun writeAndCacheLocked(
            entries: Map<String, String?>,
            sealed: Map<String, String?>,
        ) {
            batchWriter(sealed)
            for ((k, raw) in sealed) {
                if (raw == null) {
                    cache.remove(k)
                } else {
                    cache[k] = raw to entries.getValue(k)!!
                }
            }
        }

        private fun evictIfUnchanged(key: String, failedRaw: String) {
            synchronized(lock) {
                if (reader(key) == failedRaw) {
                    runCatching {
                        batchWriter(mapOf(key to null))
                        cache.remove(key)
                    }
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

        private fun recoverAndWriteBatch(entries: Map<String, String?>, failedEpoch: Long) {
            synchronized(lock) {
                val activeKey = recoverKeyLocked(failedEpoch) ?: keyProvider()
                val sealed = encryptBatch(entries) { activeKey }
                writeAndCacheLocked(entries, sealed)
            }
        }
    }

    fun commitSharedPreferencesBatch(prefs: SharedPreferences, entries: Map<String, String?>) {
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
        throw IOException("Failed to commit ${entries.size} secure preference entries")
    }

    fun clearSharedPreferences(prefs: SharedPreferences) {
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
