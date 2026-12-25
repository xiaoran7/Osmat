package dev.tanner.osmat.security

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import java.security.InvalidKeyException
import java.security.KeyStore
import java.security.KeyStoreException
import java.security.ProviderException
import java.security.UnrecoverableKeyException
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

/**
 * Android Keystore AES-256-GCM master key lifecycle and single-retry recovery helper for
 * [SecureConfigStore].
 *
 * Author: Tanner
 */
internal object AndroidMasterKeySupport {
    private const val ANDROID_KEYSTORE = "AndroidKeyStore"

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

    private val androidKeyCache = MasterKeyCache(
        loadExisting = ::loadExistingAndroidMasterKey,
        deleteEntry = ::deleteAndroidMasterKey,
        generateNew = ::generateAndroidMasterKey,
    )

    fun getOrCreateMasterKey(): SecretKey = androidKeyCache.getOrCreate()

    fun resetAndRegenerateMasterKey(): SecretKey = androidKeyCache.resetAndRegenerate()

    fun isRecoverableKeystoreException(error: Throwable): Boolean =
        error is UnrecoverableKeyException ||
            error is KeyPermanentlyInvalidatedException ||
            error is InvalidKeyException ||
            error is KeyStoreException ||
            error is ProviderException

    inline fun <T> runWithRecovery(
        keyProvider: () -> SecretKey,
        noinline recoverKey: (() -> SecretKey)?,
        onReset: () -> Unit,
        block: (SecretKey) -> T,
    ): T {
        return try {
            block(keyProvider())
        } catch (error: Throwable) {
            if (recoverKey == null || !isRecoverableKeystoreException(error)) throw error
            val freshKey = recoverKey()
            onReset()
            block(freshKey)
        }
    }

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
