package dev.tanner.osmat

import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

/**
 * Regression tests for Android `memory_manage` tool operation normalization,
 * read content retention, `query` line filtering, and mutation content stripping.
 *
 * Author: Tanner
 */
class AndroidMemoryManageToolTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun withDeps(block: suspend (SecureConfigStore, OnDeviceAgentHelpers.ToolRuntimeDeps) -> Unit) = runBlocking {
        val tempDir = Files.createTempDirectory("osmat-memory-manage-test").toFile()
        val storageDir = File(tempDir, "storage").apply { mkdirs() }
        val workspaceDir = File(tempDir, "workspace").apply { mkdirs() }
        try {
            val store = SecureConfigStore(
                secretKey = SecureConfigStore.generateJvmTestKey(),
                storageDir = storageDir,
            )
            val deps = OnDeviceAgentHelpers.ToolRuntimeDeps(
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceDir),
                shizukuExecutor = null,
                nowPlayingController = null,
                magpieClient = null,
                dovetClient = null,
                crossDeviceBridge = null,
            )
            block(store, deps)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    private suspend fun runMemoryManage(
        deps: OnDeviceAgentHelpers.ToolRuntimeDeps,
        args: JsonObject,
    ): Pair<Boolean, JsonObject> {
        val (ok, raw) = OnDeviceAgentHelpers.executeOnDeviceTool(
            deps = deps,
            name = "memory_manage",
            args = args,
            sessionId = "sess-memory-manage",
            onTodoUpdated = {},
            onShellDelta = { _, _ -> },
            onActiveProcess = null,
        )
        return ok to json.parseToJsonElement(raw).jsonObject
    }

    @Test
    fun `omitted operation reads content and applies query filtering`() = withDeps { store, deps ->
        store.writeMemoryMd("alpha note\nBeta reminder\ngamma item").getOrThrow()

        val (okFull, fullObj) = runMemoryManage(deps, buildJsonObject {})
        assertTrue(okFull)
        assertEquals(true, fullObj["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("memory", fullObj["target"]?.jsonPrimitive?.contentOrNull)
        assertEquals("alpha note\nBeta reminder\ngamma item", fullObj["content"]?.jsonPrimitive?.contentOrNull)

        val (okFiltered, filteredObj) = runMemoryManage(deps, buildJsonObject {
            put("query", "beta")
        })
        assertTrue(okFiltered)
        assertEquals("Beta reminder", filteredObj["content"]?.jsonPrimitive?.contentOrNull)
    }

    @Test
    fun `uppercase and whitespace-padded read operations keep content and filter by query`() = withDeps { store, deps ->
        store.writeUserMd("Prefers concise replies\nTimezone: UTC+8\nLanguage: zh-CN").getOrThrow()

        for (op in listOf("READ", " Read ", "\tReAd\n")) {
            val (okFull, fullObj) = runMemoryManage(deps, buildJsonObject {
                put("target", "user")
                put("operation", op)
            })
            assertTrue("Expected $op to succeed", okFull)
            assertEquals(
                "Prefers concise replies\nTimezone: UTC+8\nLanguage: zh-CN",
                fullObj["content"]?.jsonPrimitive?.contentOrNull,
            )

            val (okFiltered, filteredObj) = runMemoryManage(deps, buildJsonObject {
                put("target", "user")
                put("operation", op)
                put("query", "timezone")
            })
            assertTrue("Expected filtered $op to succeed", okFiltered)
            assertEquals("Timezone: UTC+8", filteredObj["content"]?.jsonPrimitive?.contentOrNull)
        }
    }

    @Test
    fun `mutation operations strip content from tool output while persisting changes`() = withDeps { store, deps ->
        val (okWrite, writeObj) = runMemoryManage(deps, buildJsonObject {
            put("operation", "WRITE")
            put("content", "first line")
        })
        assertTrue(okWrite)
        assertNull("WRITE response must strip content", writeObj["content"])
        assertEquals("first line", store.readMemoryMd())

        val (okAppend, appendObj) = runMemoryManage(deps, buildJsonObject {
            put("operation", "append")
            put("content", "second line")
        })
        assertTrue(okAppend)
        assertNull("append response must strip content", appendObj["content"])
        assertEquals("first line\nsecond line", store.readMemoryMd())

        val (okClear, clearObj) = runMemoryManage(deps, buildJsonObject {
            put("operation", " CLEAR ")
        })
        assertTrue(okClear)
        assertNull("CLEAR response must strip content", clearObj["content"])
        assertEquals("", store.readMemoryMd())
    }

    @Test
    fun `blank operation strings fail validation instead of defaulting to read`() = withDeps { store, deps ->
        store.writeMemoryMd("kept memory").getOrThrow()

        for (op in listOf("", "   ")) {
            val (ok, obj) = runMemoryManage(deps, buildJsonObject {
                put("operation", op)
            })
            assertFalse("Expected blank operation '$op' to fail", ok)
            assertEquals(false, obj["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("unsupported_memory_operation:", obj["error"]?.jsonPrimitive?.contentOrNull)
            assertNull(obj["content"])
        }
    }
}
