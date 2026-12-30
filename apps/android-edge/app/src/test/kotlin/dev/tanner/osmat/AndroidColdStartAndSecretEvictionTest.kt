package dev.tanner.osmat

import android.content.ContextWrapper
import android.webkit.WebView
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OsmatKeepAliveService
import dev.tanner.osmat.keepalive.WebViewRecoveryHelper
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.AndroidMasterKeySupport
import dev.tanner.osmat.security.SecureConfigCrypto
import dev.tanner.osmat.security.SecureConfigStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.lang.reflect.Modifier
import java.nio.file.Files
import java.security.InvalidAlgorithmParameterException
import java.security.ProviderException
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Focused JVM unit tests for:
 * 1. Android cold-start loopback recovery when `OsmatKeepAliveService` binds with `port <= 0`
 *    before `initialLoadStarted` becomes `true`.
 * 2. GCM IV/ciphertext length validation and single-entry eviction on `InvalidAlgorithmParameterException`
 *    without blocking Gateway, AgentHub, or Magpie config saves or breaking transient Keystore guards.
 * 3. `@Volatile` JVM field visibility on `MainActivity.keepAliveService` and `MainActivity.loadedLoopbackPort`.
 *
 * Author: Tanner
 */
class AndroidColdStartAndSecretEvictionTest {

    @Test
    fun handleServiceConnected_triggersRestartOnColdStartBeforeInitialLoadStarted() {
        val tempRoot = Files.createTempDirectory("osmat-cold-start-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            val service = OsmatKeepAliveService()
            val server = LoopbackControlServer(
                requestedPort = 0,
                assetLoader = { null },
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                authToken = service.loopbackToken,
            )
            try {
                val field = OsmatKeepAliveService::class.java.getDeclaredField("loopbackServer")
                field.isAccessible = true
                field.set(service, server)
                assertEquals("Precondition: cold-start service must have boundPort == 0", 0, service.boundPort)

                val coordinator = WebViewRecoveryHelper.LoopbackRestartCoordinator()
                val webView = WebView(ContextWrapper(null))
                val loadedLatch = CountDownLatch(1)
                val loadedPort = AtomicInteger(0)
                val loadedToken = AtomicReference<String?>(null)
                val fallbackCount = AtomicInteger(0)

                WebViewRecoveryHelper.handleServiceConnected(
                    coordinator = coordinator,
                    service = service,
                    webView = webView,
                    initialLoadStarted = false,
                    loadedLoopbackPort = 0,
                    isActive = { true },
                    currentLoadedPort = { 0 },
                    dispatchOnUi = { it() },
                    onLoadSurface = { port, token ->
                        loadedPort.set(port)
                        loadedToken.set(token)
                        loadedLatch.countDown()
                    },
                    onFallback = { fallbackCount.incrementAndGet() },
                )

                assertTrue("Expected cold-start restart to complete and invoke onLoadSurface", loadedLatch.await(5, TimeUnit.SECONDS))
                assertTrue("Expected live bound port > 0", loadedPort.get() > 0)
                assertEquals(server.boundPort, loadedPort.get())
                assertEquals(service.loopbackToken, loadedToken.get())
                assertEquals(0, fallbackCount.get())
            } finally {
                server.close()
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun handleServiceConnected_routesToFallbackWhenColdStartRestartFails() {
        val service = OsmatKeepAliveService()
        assertEquals(0, service.boundPort)

        val coordinator = WebViewRecoveryHelper.LoopbackRestartCoordinator()
        val webView = WebView(ContextWrapper(null))
        val fallbackLatch = CountDownLatch(1)
        val loadSurfaceCount = AtomicInteger(0)

        WebViewRecoveryHelper.handleServiceConnected(
            coordinator = coordinator,
            service = service,
            webView = webView,
            initialLoadStarted = false,
            loadedLoopbackPort = 0,
            isActive = { true },
            currentLoadedPort = { 0 },
            dispatchOnUi = { it() },
            onLoadSurface = { _, _ -> loadSurfaceCount.incrementAndGet() },
            onFallback = { fallbackLatch.countDown() },
        )

        assertTrue("Expected failed cold-start restart to invoke onFallback", fallbackLatch.await(5, TimeUnit.SECONDS))
        assertEquals(0, loadSurfaceCount.get())
    }

    @Test
    fun decryptValue_rejectsNon12ByteIvAndShortCiphertextWhileAcceptingValidEmptyPlaintext() {
        val key = SecureConfigCrypto.generateJvmTestKey()
        val aad = "${SecureConfigStore.OSMAT_PACKAGE}:test_key"
        val enc = Base64.getUrlEncoder().withoutPadding()

        // Valid empty plaintext produces 12-byte IV and 16-byte GCM tag ciphertext and must decrypt cleanly.
        val validEmpty = SecureConfigCrypto.encryptValue("", key, aad)
        assertEquals("", SecureConfigCrypto.decryptValue(validEmpty, key, aad))

        val validIv = enc.encodeToString(ByteArray(12) { 1 })
        val validTagLenCipher = enc.encodeToString(ByteArray(16) { 2 })

        val badEnvelopes = listOf(
            "v1:${enc.encodeToString(ByteArray(8) { 1 })}:$validTagLenCipher",
            "v1:${enc.encodeToString(ByteArray(11) { 1 })}:$validTagLenCipher",
            "v1:${enc.encodeToString(ByteArray(13) { 1 })}:$validTagLenCipher",
            "v1:$validIv:${enc.encodeToString(ByteArray(0))}",
            "v1:$validIv:${enc.encodeToString(ByteArray(15) { 2 })}",
        )
        for (bad in badEnvelopes) {
            try {
                SecureConfigCrypto.decryptValue(bad, key, aad)
                fail("Expected IllegalArgumentException for malformed envelope: $bad")
            } catch (_: IllegalArgumentException) {
            }
        }
    }

    @Test
    fun secretStorage_evictsSingleCorruptEntryOnInvalidAlgorithmParameterExceptionWithoutResettingKey() {
        val key = SecureConfigStore.generateJvmTestKey()
        val backingMap = LinkedHashMap<String, String>()
        val resets = AtomicInteger(0)
        var transientOutage = false

        val storage = AndroidMasterKeySupport.SecretStorage(
            keyProvider = { if (transientOutage) throw ProviderException("keystore busy") else key },
            keyResetter = {
                resets.incrementAndGet()
                SecureConfigStore.generateJvmTestKey()
            },
            reader = { backingMap[it] },
            batchWriter = { entries ->
                for ((name, value) in entries) {
                    if (value == null) backingMap.remove(name) else backingMap[name] = value
                }
            },
            clearStore = { backingMap.clear() },
            encrypt = { k, plain, secretKey ->
                SecureConfigStore.encryptValue(plain, secretKey, aad = "${SecureConfigStore.OSMAT_PACKAGE}:$k")
            },
            decrypt = { k, raw, secretKey ->
                if (raw == "v1:trigger:invalid_alg_param") {
                    throw InvalidAlgorithmParameterException("Invalid IV length")
                }
                SecureConfigStore.decryptValue(raw, secretKey, aad = "${SecureConfigStore.OSMAT_PACKAGE}:$k")
            },
        )

        storage.put("healthy_sibling", "keep-me")
        backingMap["corrupt_iv_key"] = "v1:trigger:invalid_alg_param"

        assertNull(storage.get("corrupt_iv_key"))
        assertFalse("InvalidAlgorithmParameterException must evict the corrupt key", backingMap.containsKey("corrupt_iv_key"))
        assertEquals("Single-entry eviction must not trigger master key reset", 0, resets.get())
        assertEquals("Healthy sibling entry must remain intact", "keep-me", storage.get("healthy_sibling"))

        // requireReadable passes once corrupt entry has been evicted.
        storage.requireReadable("corrupt_iv_key", "healthy_sibling")

        // Transient ProviderException must still NOT evict healthy keys and must make requireReadable throw.
        backingMap["transient_key"] = SecureConfigStore.encryptValue(
            "secret-val",
            key,
            aad = "${SecureConfigStore.OSMAT_PACKAGE}:transient_key",
        )
        transientOutage = true
        try {
            storage.requireReadable("transient_key")
            fail("Expected requireReadable to abort on transient ProviderException")
        } catch (_: IllegalStateException) {
        }
        assertTrue("Transient ProviderException must not evict stored entry", backingMap.containsKey("transient_key"))
        transientOutage = false
        assertEquals("secret-val", storage.get("transient_key"))
    }

    @Test
    fun configSaves_succeedAfterTruncatedIvOrCiphertextCorruptionWithoutResettingMasterKey() {
        val key = SecureConfigStore.generateJvmTestKey()
        val enc = Base64.getUrlEncoder().withoutPadding()
        val truncatedIvEnvelope = "v1:${enc.encodeToString(ByteArray(4) { 7 })}:${enc.encodeToString(ByteArray(24) { 9 })}"
        val truncatedCipherEnvelope = "v1:${enc.encodeToString(ByteArray(12) { 7 })}:${enc.encodeToString(ByteArray(8) { 9 })}"

        val backingMap = LinkedHashMap<String, String>()
        val resets = AtomicInteger(0)
        val storageDir = Files.createTempDirectory("osmat-iv-evict-saves-").toFile()
        try {
            val store = SecureConfigStore(
                keyProvider = { key },
                keyResetter = {
                    resets.incrementAndGet()
                    SecureConfigStore.generateJvmTestKey()
                },
                backingMap = backingMap,
                storageDir = storageDir,
            )

            // Seed healthy secrets across all three config domains.
            store.saveGatewayConfig(apiBaseUrl = "https://primary.example.com", apiKey = "sk-primary-ok", defaultModel = "gpt-5")
            store.saveAgentHubConfig(baseUrl = "https://hub.example.com", token = "tok-hub-ok")
            store.saveMagpiePluginConfig(
                enabled = true,
                reusePrimaryEndpoint = false,
                baseUrl = "https://magpie.example.com",
                apiKey = "mk-magpie-ok",
            )

            // Corrupt one entry per domain (truncated IV and truncated ciphertext).
            backingMap["gateway_api_key"] = truncatedIvEnvelope
            backingMap["agenthub_token"] = truncatedCipherEnvelope
            backingMap["magpie_plugin_api_key"] = truncatedIvEnvelope

            // Create a fresh store instance (cold cache) over the same backingMap and save each config.
            val coldStore = SecureConfigStore(
                keyProvider = { key },
                keyResetter = {
                    resets.incrementAndGet()
                    SecureConfigStore.generateJvmTestKey()
                },
                backingMap = backingMap,
                storageDir = storageDir,
            )

            val savedGateway = coldStore.saveGatewayConfig(apiBaseUrl = "https://primary.example.com", apiKey = "sk-primary-new")
            assertEquals("sk-primary-new", savedGateway.apiKey)
            assertEquals("gpt-5", savedGateway.defaultModel)

            val savedHub = coldStore.saveAgentHubConfig(baseUrl = "https://hub.example.com", token = "tok-hub-new")
            assertEquals("tok-hub-new", savedHub.token)

            val savedMagpie = coldStore.saveMagpiePluginConfig(
                enabled = true,
                reusePrimaryEndpoint = false,
                baseUrl = "https://magpie.example.com",
                apiKey = "mk-magpie-new",
            )
            assertEquals("mk-magpie-new", savedMagpie.apiKey)
            assertEquals("Single-entry corruption must not reset master key", 0, resets.get())
        } finally {
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun mainActivity_loopbackFieldsAreVolatileForOffMainThreadReads() {
        val keepAliveField = MainActivity::class.java.getDeclaredField("keepAliveService")
        val loadedPortField = MainActivity::class.java.getDeclaredField("loadedLoopbackPort")
        assertTrue(
            "MainActivity.keepAliveService must be @Volatile",
            Modifier.isVolatile(keepAliveField.modifiers),
        )
        assertTrue(
            "MainActivity.loadedLoopbackPort must be @Volatile",
            Modifier.isVolatile(loadedPortField.modifiers),
        )
    }
}
