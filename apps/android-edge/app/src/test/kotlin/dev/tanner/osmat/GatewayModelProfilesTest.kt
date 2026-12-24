package dev.tanner.osmat

import dev.tanner.osmat.security.ModelProfilePatch
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class GatewayModelProfilesTest {
    @Test
    fun sameOriginProfileSwitchAtomicallySwitchesAndClearsApiKeyWithoutLeakingPreviousKey() {
        val tempDir = Files.createTempDirectory("osmat-android-profiles-same-origin").toFile()
        try {
            val key = SecureConfigStore.generateJvmTestKey()
            val backing = LinkedHashMap<String, String>()
            val store = SecureConfigStore(secretKey = key, backingMap = backing, storageDir = tempDir)
            val sharedBase = "https://llm.internal.example.com/v1"

            // Save two same-origin profiles: A (with key) and B (no key)
            val initial = store.saveGatewayConfig(
                modelProfiles = listOf(
                    ModelProfilePatch(
                        id = "prof_a",
                        name = "Gateway Keyed",
                        presetId = "custom",
                        baseUrl = sharedBase,
                        apiKey = "sk-same-origin-alpha-1111",
                        defaultModelId = "model-a",
                    ),
                    ModelProfilePatch(
                        id = "prof_b",
                        name = "Gateway Public",
                        presetId = "custom",
                        baseUrl = sharedBase,
                        apiKey = "",
                        defaultModelId = "model-b",
                    ),
                ),
                activeModelProfileId = "prof_a",
            )
            assertEquals("prof_a", initial.activeModelProfileId)
            assertEquals("sk-same-origin-alpha-1111", initial.apiKey)
            assertEquals("model-a", initial.defaultModel)

            // Switch to same-origin profile B (no key) -> active apiKey MUST be cleared, NOT reusing A's key
            val switchedToB = store.saveGatewayConfig(activeModelProfileId = "prof_b")
            assertEquals("prof_b", switchedToB.activeModelProfileId)
            assertEquals(sharedBase, switchedToB.apiBaseUrl)
            assertEquals("model-b", switchedToB.defaultModel)
            assertEquals("", switchedToB.apiKey)
            assertFalse(switchedToB.toPublicJson()["hasApiKey"]?.jsonPrimitive?.booleanOrNull == true)

            // Switch back to A -> A's key is atomically restored
            val switchedBackToA = store.saveGatewayConfig(activeModelProfileId = "prof_a")
            assertEquals("prof_a", switchedBackToA.activeModelProfileId)
            assertEquals("sk-same-origin-alpha-1111", switchedBackToA.apiKey)
            assertEquals("model-a", switchedBackToA.defaultModel)

            // Give B its own distinct key on the same origin, then switch A <-> B
            store.saveGatewayConfig(
                modelProfiles = listOf(
                    ModelProfilePatch(id = "prof_a", name = "Gateway Keyed", presetId = "custom", baseUrl = sharedBase, defaultModelId = "model-a"),
                    ModelProfilePatch(id = "prof_b", name = "Gateway Secondary", presetId = "custom", baseUrl = sharedBase, apiKey = "sk-same-origin-beta-2222", defaultModelId = "model-b"),
                ),
                activeModelProfileId = "prof_b",
            )
            assertEquals("sk-same-origin-beta-2222", store.getGatewayConfig().apiKey)
            assertEquals("sk-same-origin-alpha-1111", store.saveGatewayConfig(activeModelProfileId = "prof_a").apiKey)
            assertEquals("sk-same-origin-beta-2222", store.saveGatewayConfig(activeModelProfileId = "prof_b").apiKey)

            // Restart simulation: reload from encrypted backingMap
            val reloaded = SecureConfigStore(secretKey = key, backingMap = backing, storageDir = tempDir)
            assertEquals("prof_b", reloaded.getGatewayConfig().activeModelProfileId)
            assertEquals("sk-same-origin-beta-2222", reloaded.getGatewayConfig().apiKey)
            val afterRestartSwitchA = reloaded.saveGatewayConfig(activeModelProfileId = "prof_a")
            assertEquals("sk-same-origin-alpha-1111", afterRestartSwitchA.apiKey)
            assertEquals("model-a", afterRestartSwitchA.defaultModel)

            // Backing map must never contain plaintext keys
            val allCiphertext = backing.values.joinToString("\n")
            assertFalse(allCiphertext.contains("sk-same-origin-alpha-1111"))
            assertFalse(allCiphertext.contains("sk-same-origin-beta-2222"))
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun crossOriginSwitchAfterRestartPreservesBothKeysAndSupportsCopyKeyFromProfileId() {
        val tempDir = Files.createTempDirectory("osmat-android-profiles-cross-origin").toFile()
        try {
            val key = SecureConfigStore.generateJvmTestKey()
            val backing = LinkedHashMap<String, String>()
            val store = SecureConfigStore(secretKey = key, backingMap = backing, storageDir = tempDir)

            store.saveGatewayConfig(
                modelProfiles = listOf(
                    ModelProfilePatch(
                        id = "prof_openai",
                        name = "OpenAI",
                        presetId = "openai",
                        baseUrl = "https://api.openai.com",
                        apiKey = "sk-openai-android-8888",
                        defaultModelId = "gpt-4o",
                    ),
                    ModelProfilePatch(
                        id = "prof_deepseek",
                        name = "DeepSeek",
                        presetId = "deepseek",
                        baseUrl = "https://api.deepseek.com",
                        apiKey = "sk-deepseek-android-9999",
                        defaultModelId = "deepseek-chat",
                    ),
                ),
                activeModelProfileId = "prof_openai",
            )

            // Restart and switch across origins -> neither credential is lost
            val reloaded = SecureConfigStore(secretKey = key, backingMap = backing, storageDir = tempDir)
            val switchedDeepSeek = reloaded.saveGatewayConfig(activeModelProfileId = "prof_deepseek")
            assertEquals("https://api.deepseek.com", switchedDeepSeek.apiBaseUrl)
            assertEquals("sk-deepseek-android-9999", switchedDeepSeek.apiKey)
            assertEquals("deepseek-chat", switchedDeepSeek.defaultModel)

            val switchedOpenAi = reloaded.saveGatewayConfig(activeModelProfileId = "prof_openai")
            assertEquals("https://api.openai.com", switchedOpenAi.apiBaseUrl)
            assertEquals("sk-openai-android-8888", switchedOpenAi.apiKey)

            // Duplicate OpenAI via copyKeyFromProfileId (same origin copies key; cross-origin does not)
            val duplicated = reloaded.saveGatewayConfig(
                modelProfiles = listOf(
                    ModelProfilePatch(id = "prof_openai", name = "OpenAI", presetId = "openai", baseUrl = "https://api.openai.com", defaultModelId = "gpt-4o"),
                    ModelProfilePatch(id = "prof_deepseek", name = "DeepSeek", presetId = "deepseek", baseUrl = "https://api.deepseek.com", defaultModelId = "deepseek-chat"),
                    ModelProfilePatch(
                        id = "prof_openai_copy",
                        name = "OpenAI (Copy)",
                        presetId = "openai",
                        baseUrl = "https://api.openai.com",
                        copyKeyFromProfileId = "prof_openai",
                        defaultModelId = "gpt-4o",
                    ),
                    ModelProfilePatch(
                        id = "prof_cross_origin_spoof",
                        name = "Cross Origin Spoof",
                        presetId = "custom",
                        baseUrl = "https://evil.example.com",
                        copyKeyFromProfileId = "prof_openai",
                        defaultModelId = "gpt-4o",
                    ),
                ),
                activeModelProfileId = "prof_openai_copy",
            )
            assertEquals("sk-openai-android-8888", duplicated.apiKey)
            assertEquals("", duplicated.modelProfiles.first { it.id == "prof_cross_origin_spoof" }.apiKey)

            // Public JSON never leaks raw keys
            val pubProfiles = duplicated.toPublicJson()["modelProfiles"]!!.jsonArray
            for (entry in pubProfiles) {
                assertEquals("", entry.jsonObject["apiKey"]?.jsonPrimitive?.contentOrNull)
            }
            assertTrue(pubProfiles.first { it.jsonObject["id"]?.jsonPrimitive?.contentOrNull == "prof_openai_copy" }.jsonObject["hasApiKey"]?.jsonPrimitive?.booleanOrNull == true)

            // Probe isolation: omitted profileId -> null; keyless profile -> ""; keyed same-origin -> key
            assertNull(reloaded.resolveProfileApiKeyForProbe(null, "https://api.openai.com"))
            assertEquals("sk-openai-android-8888", reloaded.resolveProfileApiKeyForProbe("prof_openai_copy", "https://api.openai.com"))
            assertEquals("", reloaded.resolveProfileApiKeyForProbe("prof_cross_origin_spoof", "https://evil.example.com"))
            assertEquals("", reloaded.resolveProfileApiKeyForProbe("prof_openai_copy", "https://other.example.com"))
        } finally {
            tempDir.deleteRecursively()
        }
    }
}
