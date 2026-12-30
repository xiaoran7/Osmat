package dev.tanner.osmat

import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.security.SecureConfigStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class OnDeviceAgentHelpersPersonaTest {
    private inline fun withTempConfigStore(block: (SecureConfigStore) -> Unit) {
        val tempRoot = Files.createTempDirectory("osmat-persona-test-").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            block(store)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun buildSystemPromptPrependsAssistantInstructionBeforeStartInstruction() = withTempConfigStore { store ->
        val prompt = OnDeviceAgentHelpers.buildSystemPrompt(
            configStore = store,
            startInstruction = "GLOBAL_START_INSTRUCTION",
            harnessMode = "auto",
            permissionPolicy = "auto",
            assistantInstruction = "PERSONA_INSTRUCTION",
        )
        val personaIndex = prompt.indexOf("PERSONA_INSTRUCTION")
        val globalIndex = prompt.indexOf("GLOBAL_START_INSTRUCTION")
        assertTrue("Expected persona instruction in system prompt", personaIndex >= 0)
        assertTrue("Expected global startInstruction after persona instruction", globalIndex > personaIndex)
        assertTrue(
            "Expected persona instruction separated from global instruction",
            prompt.contains("PERSONA_INSTRUCTION\n\nGLOBAL_START_INSTRUCTION"),
        )
    }

    @Test
    fun buildSystemPromptFallsBackCleanlyWhenAssistantInstructionIsBlank() = withTempConfigStore { store ->
        val prompt = OnDeviceAgentHelpers.buildSystemPrompt(
            configStore = store,
            startInstruction = "GLOBAL_ONLY_INSTRUCTION",
            harnessMode = "auto",
            permissionPolicy = "auto",
            assistantInstruction = "   ",
        )
        assertTrue("Expected global instruction in prompt", prompt.contains("GLOBAL_ONLY_INSTRUCTION"))
        assertEquals(-1, prompt.indexOf("PERSONA_INSTRUCTION"))
    }
}
