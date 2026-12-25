package dev.tanner.osmat

import dev.tanner.osmat.keepalive.OnDeviceWebAndSearchTools
import dev.tanner.osmat.keepalive.SniPinnedSslSocket
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.lang.reflect.Proxy as ReflectProxy
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.Proxy
import java.net.Socket
import java.net.URL
import java.security.KeyStore
import java.security.cert.Certificate
import java.security.cert.X509Certificate
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.ExtendedSSLSession
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLException
import javax.net.ssl.SSLParameters
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.SSLSession
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManagerFactory
import kotlin.io.path.createTempDirectory

/**
 * TLS SNI pinning, fail-fast SSLException failover, and OpenJDK fallback certificate verification tests.
 *
 * Author: Tanner
 */
class OnDeviceWebToolsTlsPinningTest {

    @Test
    fun sniPinnedSslSocketBlocksSetHostnameReflectionAndPreservesSniAcrossSetSslParameters() {
        val tempDir = createTempDirectory("osmat-sni-wrapper-test").toFile()
        try {
            val sslContext = createSelfSignedSslContext(tempDir, "sni-guard.example.test")
            val serverSocket = sslContext.serverSocketFactory.createServerSocket(
                0,
                2,
                InetAddress.getByName("127.0.0.1"),
            ) as SSLServerSocket
            val observedSni = AtomicReference<String?>(null)
            val serverDone = CountDownLatch(1)
            val serverThread = Thread {
                serverSocket.use { srv ->
                    runCatching {
                        val sock = srv.accept() as SSLSocket
                        sock.use { s ->
                            s.startHandshake()
                            val session = s.session as? ExtendedSSLSession
                            val sni = session?.requestedServerNames
                                ?.filterIsInstance<SNIHostName>()
                                ?.firstOrNull()
                                ?.asciiName
                            observedSni.set(sni)
                        }
                    }
                    serverDone.countDown()
                }
            }.apply { isDaemon = true; start() }

            val factory = OnDeviceWebAndSearchTools.createSniPinnedSslSocketFactory(
                sniHost = "sni-guard.example.test",
                delegate = sslContext.socketFactory,
            )
            Socket("127.0.0.1", serverSocket.localPort).use { rawSocket ->
                val wrapped = factory.createSocket(rawSocket, "93.184.216.34", serverSocket.localPort, true)
                assertTrue("Expected SniPinnedSslSocket wrapper, got ${wrapped.javaClass.name}", wrapped is SniPinnedSslSocket)
                val sslSocket = wrapped as SSLSocket

                // Simulate AOSP AndroidPlatform.configureTlsExtensions reflecting for Conscrypt setHostname(String)
                val setHostnameMethod = runCatching {
                    sslSocket.javaClass.getMethod("setHostname", String::class.java)
                }.getOrNull()
                assertEquals(null, setHostnameMethod)

                // Simulate caller attempting to clear serverNames or overwrite with another SNI while setting protocols
                sslSocket.sslParameters = SSLParameters().apply {
                    serverNames = emptyList()
                    protocols = sslSocket.enabledProtocols
                }
                assertEquals(listOf(SNIHostName("sni-guard.example.test")), sslSocket.sslParameters.serverNames)

                sslSocket.sslParameters = SSLParameters().apply {
                    serverNames = listOf(SNIHostName("wrong-override.example.test"))
                    cipherSuites = sslSocket.enabledCipherSuites
                }
                assertEquals(listOf(SNIHostName("sni-guard.example.test")), sslSocket.sslParameters.serverNames)

                sslSocket.startHandshake()
            }

            assertTrue("Server handshake did not finish in time", serverDone.await(5, TimeUnit.SECONDS))
            serverThread.join(3_000)
            assertEquals("sni-guard.example.test", observedSni.get())
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun readBoundedHttpDoesNotRetrySubsequentAddressesOnSslException() {
        val tempDir = createTempDirectory("osmat-ssl-failfast-test").toFile()
        try {
            val sslContext = createSelfSignedSslContext(tempDir, "valid.example.test")
            val serverSocket = sslContext.serverSocketFactory.createServerSocket(
                0,
                2,
                InetAddress.getByName("127.0.0.1"),
            ) as SSLServerSocket
            val serverThread = Thread {
                serverSocket.use { srv ->
                    runCatching {
                        val sock = srv.accept() as SSLSocket
                        sock.use { it.startHandshake() }
                    }
                }
            }.apply { isDaemon = true; start() }

            val attemptedHosts = mutableListOf<String>()
            val config = OnDeviceWebAndSearchTools.HttpRequestConfig(
                resolveHost = {
                    arrayOf(
                        InetAddress.getByName("93.184.216.34"),
                        InetAddress.getByName("93.184.216.35"),
                    )
                },
                openConnection = { pinnedUrl, proxy ->
                    assertEquals(Proxy.NO_PROXY, proxy)
                    attemptedHosts.add(pinnedUrl.host)
                    URL("https", "127.0.0.1", serverSocket.localPort, pinnedUrl.file)
                        .openConnection(Proxy.NO_PROXY) as HttpURLConnection
                },
                baseSslSocketFactory = { sslContext.socketFactory },
                baseHostnameVerifier = HttpsURLConnection.getDefaultHostnameVerifier(),
            )

            val failure = runCatching {
                OnDeviceWebAndSearchTools.readBoundedHttp(
                    rawUrl = "https://mismatch.example.test/failfast",
                    timeoutMs = 5_000,
                    config = config,
                )
            }.exceptionOrNull()
            serverThread.join(3_000)

            assertTrue("Expected SSLException on cert mismatch, got $failure", failure is SSLException)
            assertEquals(listOf("93.184.216.34"), attemptedHosts)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun openJdkFallbackVerifierRejectsSingleLabelWildcardsAndCnWithoutSan() {
        // RFC 6125: wildcard suffix must contain at least two labels
        assertFalse(OnDeviceWebAndSearchTools.matchesDnsPattern("foo.com", "*.com"))
        assertFalse(OnDeviceWebAndSearchTools.matchesDnsPattern("bar.test", "*.test"))
        assertFalse(OnDeviceWebAndSearchTools.matchesDnsPattern("a..com", "*..com"))
        assertTrue(OnDeviceWebAndSearchTools.matchesDnsPattern("api.example.test", "*.example.test"))
        assertFalse(OnDeviceWebAndSearchTools.matchesDnsPattern("a.b.example.test", "*.example.test"))
        assertFalse(OnDeviceWebAndSearchTools.matchesDnsPattern("example.test", "*.example.test"))

        val tempDir = createTempDirectory("osmat-cert-fallback-test").toFile()
        try {
            // 1) Cert with single-label wildcard SAN (*.com) must be rejected
            val wildcardComCert = generateLeafCert(
                tempDir = tempDir,
                alias = "wild-com",
                dname = "CN=wild.com",
                sanExt = "SAN=dns:*.com",
            )
            assertFalse(
                OnDeviceWebAndSearchTools.verifyPinnedHostname(
                    expectedHost = "victim.com",
                    session = sessionWithCert(wildcardComCert),
                    baseVerifier = HttpsURLConnection.getDefaultHostnameVerifier(),
                ),
            )

            // 2) Cert with no SAN and escaped-comma CN spoofing in O=... must be rejected (SAN-only)
            val cnSpoofCert = generateLeafCert(
                tempDir = tempDir,
                alias = "cn-spoof",
                dname = """O=Foo\, CN=victim.example.test, CN=evil.example.test""",
                sanExt = null,
            )
            assertFalse(
                OnDeviceWebAndSearchTools.verifyPinnedHostname(
                    expectedHost = "victim.example.test",
                    session = sessionWithCert(cnSpoofCert),
                    baseVerifier = HttpsURLConnection.getDefaultHostnameVerifier(),
                ),
            )
            assertFalse(
                OnDeviceWebAndSearchTools.verifyPinnedHostname(
                    expectedHost = "evil.example.test",
                    session = sessionWithCert(cnSpoofCert),
                    baseVerifier = HttpsURLConnection.getDefaultHostnameVerifier(),
                ),
            )

            // 3) Cert with valid wildcard SAN (*.example.test) matches single-label subdomain
            val validWildcardCert = generateLeafCert(
                tempDir = tempDir,
                alias = "wild-valid",
                dname = "CN=unused.invalid",
                sanExt = "SAN=dns:*.example.test",
            )
            assertTrue(
                OnDeviceWebAndSearchTools.verifyPinnedHostname(
                    expectedHost = "api.example.test",
                    session = sessionWithCert(validWildcardCert),
                    baseVerifier = HttpsURLConnection.getDefaultHostnameVerifier(),
                ),
            )
            assertFalse(
                OnDeviceWebAndSearchTools.verifyPinnedHostname(
                    expectedHost = "deep.api.example.test",
                    session = sessionWithCert(validWildcardCert),
                    baseVerifier = HttpsURLConnection.getDefaultHostnameVerifier(),
                ),
            )
        } finally {
            tempDir.deleteRecursively()
        }
    }

    private fun sessionWithCert(cert: X509Certificate): SSLSession =
        ReflectProxy.newProxyInstance(
            SSLSession::class.java.classLoader,
            arrayOf(SSLSession::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPeerCertificates" -> arrayOf<Certificate>(cert)
                "getPeerHost" -> "93.184.216.34"
                "getPeerPort" -> 443
                "isValid" -> true
                else -> null
            }
        } as SSLSession

    private fun generateLeafCert(
        tempDir: File,
        alias: String,
        dname: String,
        sanExt: String?,
    ): X509Certificate {
        val keystoreFile = File(tempDir, "$alias.p12")
        val password = "changeit"
        val keytoolPath = File(System.getProperty("java.home"), "bin/keytool").absolutePath
        val cmd = mutableListOf(
            keytoolPath,
            "-genkeypair",
            "-alias", alias,
            "-keyalg", "RSA",
            "-keysize", "2048",
            "-validity", "2",
            "-storetype", "PKCS12",
            "-keystore", keystoreFile.absolutePath,
            "-storepass", password,
            "-keypass", password,
            "-dname", dname,
        )
        if (sanExt != null) {
            cmd.add("-ext")
            cmd.add(sanExt)
        }
        val proc = ProcessBuilder(cmd).redirectErrorStream(true).start()
        val output = proc.inputStream.bufferedReader().readText()
        assertEquals("keytool failed: $output", 0, proc.waitFor())

        val ks = KeyStore.getInstance("PKCS12")
        keystoreFile.inputStream().use { ks.load(it, password.toCharArray()) }
        return ks.getCertificate(alias) as X509Certificate
    }

    private fun createSelfSignedSslContext(tempDir: File, dnsName: String): SSLContext {
        val keystoreFile = File(tempDir, "test-$dnsName.p12")
        val password = "changeit"
        val keytoolPath = File(System.getProperty("java.home"), "bin/keytool").absolutePath
        val proc = ProcessBuilder(
            keytoolPath,
            "-genkeypair",
            "-alias", "test",
            "-keyalg", "RSA",
            "-keysize", "2048",
            "-validity", "2",
            "-storetype", "PKCS12",
            "-keystore", keystoreFile.absolutePath,
            "-storepass", password,
            "-keypass", password,
            "-dname", "CN=$dnsName",
            "-ext", "SAN=dns:$dnsName",
        ).redirectErrorStream(true).start()
        val output = proc.inputStream.bufferedReader().readText()
        assertEquals("keytool failed: $output", 0, proc.waitFor())

        val ks = KeyStore.getInstance("PKCS12")
        keystoreFile.inputStream().use { ks.load(it, password.toCharArray()) }
        val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply {
            init(ks, password.toCharArray())
        }
        val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply {
            init(ks)
        }
        return SSLContext.getInstance("TLS").apply {
            init(kmf.keyManagers, tmf.trustManagers, null)
        }
    }
}
