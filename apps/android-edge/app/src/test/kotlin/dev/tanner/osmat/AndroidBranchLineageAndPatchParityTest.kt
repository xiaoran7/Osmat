package dev.tanner.osmat

import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.WireGenerationParams
import dev.tanner.osmat.security.BranchSessionResult
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SessionStoreSupport
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.double
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files

/**
 * JVM unit tests verifying Android standalone session branch lineage, generationParams/groupId
 * parity, legacy JSON backward compatibility, and PATCH summary/modelId guards.
 *
 * Author: Tanner
 */
class AndroidBranchLineageAndPatchParityTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun sampleSourceSession(): SecureConfigStore.StoredSessionRecord =
        SecureConfigStore.StoredSessionRecord(
            id = "sess-root",
            title = "Root Chat",
            modelId = "gpt-5.4",
            createdAt = 10_000L,
            updatedAt = 20_000L,
            groupId = "grp-origin",
            harnessMode = "pi-sovereign",
            executionPlane = "phone-direct-api",
            strengthProfile = "strong",
            effort = "high",
            allowedTools = listOf("shell", "read_file"),
            generationParams = WireGenerationParams(
                temperature = 0.35,
                topP = 0.9,
                maxOutputTokens = 2048,
            ),
            messages = listOf(
                SecureConfigStore.StoredSessionMessage(
                    role = "user",
                    content = "First question",
                    timestampMs = 11_000L,
                    entryId = "u-1",
                ),
                SecureConfigStore.StoredSessionMessage(
                    role = "assistant",
                    content = "First answer",
                    timestampMs = 12_000L,
                    entryId = "a-1",
                ),
                SecureConfigStore.StoredSessionMessage(
                    role = "user",
                    content = "Second question",
                    timestampMs = 13_000L,
                    entryId = "u-2",
                ),
                SecureConfigStore.StoredSessionMessage(
                    role = "assistant",
                    content = "Second answer",
                    timestampMs = 14_000L,
                    entryId = "a-2",
                ),
            ),
        )

    @Test
    fun branchPreservesLineageGenerationParamsAndTriStateGroupIdAcrossModes() {
        val tempRoot = Files.createTempDirectory("osmat-branch-lineage-").toFile()
        val key = SecureConfigStore.generateJvmTestKey()
        val storeDir = File(tempRoot, "store")
        val store = SecureConfigStore(key, storageDir = storeDir)
        try {
            val source = sampleSourceSession()
            store.upsertSession(source)

            // 1. Inclusive branch by entryId with inherited groupId (omitted)
            val inclusive = store.branchSessionWithResult(
                sourceSessionId = source.id,
                entryId = "a-1",
                newSessionId = "branch-inclusive",
                newTitle = "Inclusive Branch",
            ) as BranchSessionResult.Success
            assertEquals("sess-root", inclusive.session.parentSessionId)
            assertEquals("a-1", inclusive.session.branchedFromEntryId)
            assertEquals("grp-origin", inclusive.session.groupId)
            assertEquals(source.generationParams, inclusive.session.generationParams)
            assertEquals(listOf("u-1", "a-1"), inclusive.session.messages.map { it.entryId })

            // 2. Exclusive branch by beforeEntryId with overridden trimmed groupId
            val beforeMid = store.branchSessionWithResult(
                sourceSessionId = source.id,
                entryId = "u-2",
                newSessionId = "branch-before-mid",
                beforeEntry = true,
                groupId = "  grp-override  ",
            ) as BranchSessionResult.Success
            assertEquals("sess-root", beforeMid.session.parentSessionId)
            assertEquals("a-1", beforeMid.session.branchedFromEntryId)
            assertEquals("grp-override", beforeMid.session.groupId)
            assertEquals(source.generationParams, beforeMid.session.generationParams)
            assertEquals(listOf("u-1", "a-1"), beforeMid.session.messages.map { it.entryId })

            // 3. Exclusive branch before first entry leaves empty messages & empty branchedFromEntryId
            val beforeFirst = store.branchSessionWithResult(
                sourceSessionId = source.id,
                entryId = "u-1",
                newSessionId = "branch-before-first",
                beforeEntry = true,
                groupId = "",
            ) as BranchSessionResult.Success
            assertEquals("sess-root", beforeFirst.session.parentSessionId)
            assertEquals("", beforeFirst.session.branchedFromEntryId)
            assertEquals("", beforeFirst.session.groupId)
            assertTrue(beforeFirst.session.messages.isEmpty())
            val beforeFirstJson = beforeFirst.session.toJson()
            assertEquals("sess-root", beforeFirstJson["parentSessionId"]?.jsonPrimitive?.content)
            assertFalse(beforeFirstJson.containsKey("branchedFromEntryId"))
            assertEquals(JsonNull, beforeFirstJson["groupId"])

            // 4. Full-session branch (empty entryId) resolves last kept entry ID
            val fullBranch = store.branchSessionWithResult(
                sourceSessionId = source.id,
                entryId = "",
                newSessionId = "branch-full",
            ) as BranchSessionResult.Success
            assertEquals("sess-root", fullBranch.session.parentSessionId)
            assertEquals("a-2", fullBranch.session.branchedFromEntryId)
            assertEquals("grp-origin", fullBranch.session.groupId)
            assertEquals(source.generationParams, fullBranch.session.generationParams)
            assertEquals(4, fullBranch.session.messages.size)

            // 5. Subsequent message append preserves parentSessionId and branchedFromEntryId across restart
            val appended = store.appendSessionTurn(
                sessionId = "branch-inclusive",
                modelId = "gpt-5.4",
                userText = "Follow up on branch",
                assistantText = "Continued answer",
            )
            assertEquals("sess-root", appended.parentSessionId)
            assertEquals("a-1", appended.branchedFromEntryId)
            assertEquals(source.generationParams, appended.generationParams)

            val reopened = SecureConfigStore(key, storageDir = storeDir)
            val reloaded = requireNotNull(reopened.getSession("branch-inclusive"))
            assertEquals("sess-root", reloaded.parentSessionId)
            assertEquals("a-1", reloaded.branchedFromEntryId)
            assertEquals(source.generationParams, reloaded.generationParams)
            assertEquals(4, reloaded.messages.size)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun legacySessionJsonWithoutLineageDeserializesCleanlyAndOmitsBlankKeysInApiJson() {
        val legacyJson = """
            {
              "id": "legacy-sess-1",
              "title": "Legacy Chat",
              "modelId": "gpt-4.1",
              "createdAt": 1000,
              "updatedAt": 2000,
              "messages": [],
              "pinned": false,
              "archived": false,
              "groupId": "",
              "harnessMode": "auto",
              "executionPlane": "phone-direct-api"
            }
        """.trimIndent()

        val decoded = json.decodeFromString<SecureConfigStore.StoredSessionRecord>(legacyJson)
        assertEquals("legacy-sess-1", decoded.id)
        assertEquals("", decoded.parentSessionId)
        assertEquals("", decoded.branchedFromEntryId)

        val apiJson = SessionStoreSupport.sessionRecordToJson(decoded)
        assertFalse(apiJson.containsKey("parentSessionId"))
        assertFalse(apiJson.containsKey("branchedFromEntryId"))
    }

    @Test
    fun loopbackHttpBranchAndPatchEnforceLineageSummaryAndModelIdParity() {
        val tempRoot = Files.createTempDirectory("osmat-http-parity-").toFile()
        val key = SecureConfigStore.generateJvmTestKey()
        val storeDir = File(tempRoot, "store")
        val store = SecureConfigStore(key, storageDir = storeDir)
        try {
            store.upsertSession(sampleSourceSession())

            LoopbackControlServer(
                requestedPort = 0,
                assetLoader = { null },
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                authToken = "tok-parity",
            ).use { server ->
                val port = server.start()

                // POST /branch with omitted groupId inherits source.groupId, lineage, and generationParams
                val (code1, body1) = rawHttp(
                    port, "POST", "/v1/sessions/sess-root/branch", "tok-parity",
                    """{"entryId":"a-1","newSessionId":"http-branch-inherit"}""",
                )
                assertEquals(200, code1)
                val sess1 = json.parseToJsonElement(body1).jsonObject["session"]!!.jsonObject
                assertEquals("sess-root", sess1["parentSessionId"]?.jsonPrimitive?.content)
                assertEquals("a-1", sess1["branchedFromEntryId"]?.jsonPrimitive?.content)
                assertEquals("grp-origin", sess1["groupId"]?.jsonPrimitive?.content)
                val gen1 = sess1["generationParams"]!!.jsonObject
                assertEquals(0.35, gen1["temperature"]!!.jsonPrimitive.double, 1e-6)
                assertEquals(2048, gen1["maxOutputTokens"]!!.jsonPrimitive.int)

                // POST /branch with explicit groupId override trims and applies it
                val (code2, body2) = rawHttp(
                    port, "POST", "/v1/sessions/sess-root/branch", "tok-parity",
                    """{"beforeEntryId":"u-2","newSessionId":"http-branch-override","groupId":"  grp-new  "}""",
                )
                assertEquals(200, code2)
                val sess2 = json.parseToJsonElement(body2).jsonObject["session"]!!.jsonObject
                assertEquals("sess-root", sess2["parentSessionId"]?.jsonPrimitive?.content)
                assertEquals("a-1", sess2["branchedFromEntryId"]?.jsonPrimitive?.content)
                assertEquals("grp-new", sess2["groupId"]?.jsonPrimitive?.content)

                // POST /branch with groupId: null clears groupId
                val (code3, body3) = rawHttp(
                    port, "POST", "/v1/sessions/sess-root/branch", "tok-parity",
                    """{"newSessionId":"http-branch-clear","groupId":null}""",
                )
                assertEquals(200, code3)
                val sess3 = json.parseToJsonElement(body3).jsonObject["session"]!!.jsonObject
                assertEquals("sess-root", sess3["parentSessionId"]?.jsonPrimitive?.content)
                assertEquals("a-2", sess3["branchedFromEntryId"]?.jsonPrimitive?.content)
                assertEquals(JsonNull, sess3["groupId"])

                // PATCH ?summary=true returns compact summary and preserves modelId on empty string
                val (patchTrueCode, patchTrueBody) = rawHttp(
                    port, "PATCH", "/v1/sessions/sess-root?summary=true", "tok-parity",
                    """{"title":"Renamed True","modelId":""}""",
                )
                assertEquals(200, patchTrueCode)
                val patchTrueSess = json.parseToJsonElement(patchTrueBody).jsonObject["session"]!!.jsonObject
                assertEquals("Renamed True", patchTrueSess["title"]?.jsonPrimitive?.content)
                assertEquals("gpt-5.4", patchTrueSess["modelId"]?.jsonPrimitive?.content)
                assertTrue(patchTrueSess["summary"]!!.jsonPrimitive.boolean)
                assertTrue(patchTrueSess["summaryOnly"]!!.jsonPrimitive.boolean)
                assertEquals(0, patchTrueSess["entries"]!!.jsonArray.size)
                assertEquals(4, patchTrueSess["entryCount"]!!.jsonPrimitive.int)

                // PATCH ?summary=TRUE (case-insensitive) with whitespace modelId still keeps stored modelId
                val (patchUpperCode, patchUpperBody) = rawHttp(
                    port, "PATCH", "/v1/sessions/sess-root?summary=TRUE", "tok-parity",
                    """{"modelId":"   ","pinned":true}""",
                )
                assertEquals(200, patchUpperCode)
                val patchUpperSess = json.parseToJsonElement(patchUpperBody).jsonObject["session"]!!.jsonObject
                assertEquals("gpt-5.4", patchUpperSess["modelId"]?.jsonPrimitive?.content)
                assertTrue(patchUpperSess["pinned"]!!.jsonPrimitive.boolean)
                assertTrue(patchUpperSess["summary"]!!.jsonPrimitive.boolean)
                assertTrue(patchUpperSess["summaryOnly"]!!.jsonPrimitive.boolean)
                assertEquals(0, patchUpperSess["entries"]!!.jsonArray.size)

                // PATCH ?summary=1 with non-blank modelId updates modelId and returns compact summary
                val (patchOneCode, patchOneBody) = rawHttp(
                    port, "PATCH", "/v1/sessions/sess-root?summary=1", "tok-parity",
                    """{"modelId":"  claude-sonnet-4-6  "}""",
                )
                assertEquals(200, patchOneCode)
                val patchOneSess = json.parseToJsonElement(patchOneBody).jsonObject["session"]!!.jsonObject
                assertEquals("claude-sonnet-4-6", patchOneSess["modelId"]?.jsonPrimitive?.content)
                assertTrue(patchOneSess["summary"]!!.jsonPrimitive.boolean)
                assertTrue(patchOneSess["summaryOnly"]!!.jsonPrimitive.boolean)
                assertEquals(0, patchOneSess["entries"]!!.jsonArray.size)
            }

            assertEquals("claude-sonnet-4-6", store.getSession("sess-root")?.modelId)
            assertNull(store.getSession("http-branch-clear")?.groupId?.takeIf { it.isNotBlank() })
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    private fun rawHttp(
        port: Int,
        method: String,
        path: String,
        token: String,
        body: String,
    ): Pair<Int, String> {
        val bodyBytes = body.toByteArray(StandardCharsets.UTF_8)
        Socket("127.0.0.1", port).use { sock ->
            sock.soTimeout = 5_000
            val req = buildString {
                append("$method $path HTTP/1.1\r\n")
                append("Host: 127.0.0.1:$port\r\n")
                append("X-Osmat-Token: $token\r\n")
                append("Content-Type: application/json\r\n")
                append("Content-Length: ${bodyBytes.size}\r\n")
                append("Connection: close\r\n\r\n")
            }
            val out = sock.getOutputStream()
            out.write(req.toByteArray(StandardCharsets.UTF_8))
            out.write(bodyBytes)
            out.flush()
            val raw = sock.getInputStream().readBytes().toString(StandardCharsets.UTF_8)
            val split = raw.indexOf("\r\n\r\n")
            val head = if (split >= 0) raw.substring(0, split) else raw
            val respBody = if (split >= 0) raw.substring(split + 4) else ""
            val code = head.lineSequence().firstOrNull()?.split(" ")?.getOrNull(1)?.toIntOrNull() ?: -1
            return code to respBody
        }
    }
}
