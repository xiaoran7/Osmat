package dev.tanner.osmat

import dev.tanner.osmat.keepalive.HttpOriginGuard
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.security.GatewayModelProfiles
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.StoredModelProfile
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.nio.file.Files

class GatewayModelProfilesUrlSecurityTest {

    @Test
    fun publicProjectionAndNormalizationStripEmbeddedUrlCredentialsForActiveAndInactiveProfiles() {
        val activeSecret = listOf("synth", "android", "active", "311").joinToString("_")
        val inactiveSecret = listOf("synth", "android", "inactive", "312").joinToString("_")
        val activeCredUrl = "https://u_active:$activeSecret@active.example.test/v1"
        val inactiveCredUrl = "https://u_inactive:$inactiveSecret@inactive.example.test/v1"

        assertTrue(HttpOriginGuard.hasEmbeddedUrlCredentials(activeCredUrl))
        assertFalse(HttpOriginGuard.hasEmbeddedUrlCredentials("https://api.example.test/v1/user@domain"))
        assertFalse(HttpOriginGuard.hasEmbeddedUrlCredentials("https://api.example.test?email=user@domain"))
        assertFalse(GatewayModelProfiles.hasValidOrigin(activeCredUrl))

        val rawLegacy = listOf(
            StoredModelProfile(
                id = "prof_active",
                name = "Active",
                presetId = "custom",
                baseUrl = activeCredUrl,
                apiKey = "synth-k1",
                defaultModelId = "m1",
            ),
            StoredModelProfile(
                id = "prof_inactive",
                name = "Inactive",
                presetId = "custom",
                baseUrl = inactiveCredUrl,
                apiKey = "synth-k2",
                defaultModelId = "m2",
            ),
        )

        val directPublicJson = GatewayModelProfiles.toPublicProfilesJson(rawLegacy) { "••••" }.toString()
        assertFalse("Public profiles JSON must not leak active embedded secret", directPublicJson.contains(activeSecret))
        assertFalse("Public profiles JSON must not leak inactive embedded secret", directPublicJson.contains(inactiveSecret))
        assertTrue(directPublicJson.contains("https://active.example.test/v1"))
        assertTrue(directPublicJson.contains("https://inactive.example.test/v1"))

        val unified = GatewayModelProfiles.normalizeUnifiedGatewayEndpoint(
            rawProfiles = rawLegacy,
            activeId = "prof_active",
            fallbackBaseUrl = activeCredUrl,
            fallbackApiKey = "synth-k1",
            fallbackModel = "m1",
        )
        assertEquals("", unified.apiKey)
        assertEquals("", unified.profiles[0].apiKey)
        assertEquals("", unified.profiles[1].apiKey)

        val gatewayPublic = SecureConfigStore.StandaloneGatewayConfig(
            apiBaseUrl = unified.apiBaseUrl,
            apiKey = unified.apiKey,
            modelProfiles = unified.profiles,
            activeModelProfileId = unified.activeId,
        ).toPublicJson().toString()
        assertFalse(gatewayPublic.contains(activeSecret))
        assertFalse(gatewayPublic.contains(inactiveSecret))
        assertTrue(gatewayPublic.contains("https://active.example.test/v1"))
        assertTrue(gatewayPublic.contains("https://inactive.example.test/v1"))
    }

    @Test
    fun loopbackConfigSaveRejectsEmbeddedUrlCredentialsInActiveInactiveAndTopLevelWithoutEchoing() {
        val tempRoot = Files.createTempDirectory("osmat-url-cred-loopback-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        val token = "test-loopback-token-url-guard"
        val activeSecret = listOf("synth", "loopback", "active", "411").joinToString("_")
        val inactiveSecret = listOf("synth", "loopback", "inactive", "412").joinToString("_")

        fun postConfig(port: Int, body: String): Pair<Int, String> {
            val conn = (URL("http://127.0.0.1:$port/v1/config").openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
                setRequestProperty("X-Osmat-Token", token)
            }
            conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            val stream = if (code >= 400) conn.errorStream else conn.inputStream
            val text = stream?.bufferedReader()?.readText().orEmpty()
            conn.disconnect()
            return code to text
        }

        try {
            LoopbackControlServer(requestedPort = 0, configStore = store, authToken = token).use { server ->
                val port = server.start()

                // Seed a valid profile first
                val (seedCode, _) = postConfig(
                    port,
                    """{"activeModelProfileId":"prof_clean","modelProfiles":[{"id":"prof_clean","name":"Clean","presetId":"openai","baseUrl":"https://api.openai.com/v1","defaultModelId":"gpt-4o"}]}""",
                )
                assertEquals(200, seedCode)

                // Reject inactive profile with embedded credentials without echoing
                val (badInactiveCode, badInactiveBody) = postConfig(
                    port,
                    """{"activeModelProfileId":"prof_clean","modelProfiles":[{"id":"prof_clean","name":"Clean","presetId":"openai","baseUrl":"https://api.openai.com/v1","defaultModelId":"gpt-4o"},{"id":"prof_bad","name":"Bad","presetId":"custom","baseUrl":"https://bob:$inactiveSecret@inactive.example.test/v1","defaultModelId":"m2"}]}""",
                )
                assertEquals(400, badInactiveCode)
                assertTrue(badInactiveBody.contains("EMBEDDED_URL_CREDENTIALS_NOT_ALLOWED"))
                assertFalse("Error body must not echo inactive secret", badInactiveBody.contains(inactiveSecret))
                assertFalse("Error body must not echo username", badInactiveBody.contains("bob:"))

                // Reject top-level apiBaseUrl with embedded credentials without echoing
                val (badTopCode, badTopBody) = postConfig(
                    port,
                    """{"apiBaseUrl":"https://alice:$activeSecret@active.example.test/v1"}""",
                )
                assertEquals(400, badTopCode)
                assertTrue(badTopBody.contains("EMBEDDED_URL_CREDENTIALS_NOT_ALLOWED"))
                assertFalse("Error body must not echo active secret", badTopBody.contains(activeSecret))

                // Existing stored config remains intact
                val after = store.getGatewayConfig()
                assertEquals(1, after.modelProfiles.size)
                assertEquals("https://api.openai.com/v1", after.apiBaseUrl)
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }
}
