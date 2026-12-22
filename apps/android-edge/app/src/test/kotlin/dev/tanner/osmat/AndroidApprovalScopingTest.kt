package dev.tanner.osmat

import dev.tanner.osmat.keepalive.AndroidRunRegistry
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

class AndroidApprovalScopingTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun `AndroidRunRegistry scopes resolveApproval by sessionId, runId, and toolCallId and rejects mismatches or ambiguity`() = runBlocking {
        val registry = AndroidRunRegistry()
        try {
            val decA = CompletableDeferred<AndroidRunRegistry.ApprovalDecision>()
            val decB = CompletableDeferred<AndroidRunRegistry.ApprovalDecision>()
            val readyA = CompletableDeferred<Unit>()
            val readyB = CompletableDeferred<Unit>()

            registry.startDetachedRun("run_a", "sess_a") { handle ->
                readyA.complete(Unit)
                val d = handle.awaitApproval(
                    turn = 1,
                    toolCallId = "shared_tc",
                    toolName = "exec_shell",
                    input = buildJsonObject { put("command", "echo A") },
                    code = "POLICY",
                    reason = "Confirm A",
                    risk = "high",
                )
                decA.complete(d)
            }
            registry.startDetachedRun("run_b", "sess_b") { handle ->
                readyB.complete(Unit)
                val d = handle.awaitApproval(
                    turn = 1,
                    toolCallId = "shared_tc",
                    toolName = "exec_shell",
                    input = buildJsonObject { put("command", "echo B") },
                    code = "POLICY",
                    reason = "Confirm B",
                    risk = "high",
                )
                decB.complete(d)
            }

            readyA.await()
            readyB.await()
            // Wait until both runs register pendingApproval
            val deadline = System.currentTimeMillis() + 5_000
            while (System.currentTimeMillis() < deadline) {
                val active = registry.listActiveRuns()
                val pendingCount = active.count { el ->
                    (el as? JsonObject)?.get("pendingApproval") is JsonObject
                }
                if (pendingCount == 2) break
                Thread.sleep(20)
            }

            // 1. Legacy unscoped call while two active runs share toolCallId -> conflict ambiguous_tool_call_id
            val ambig = registry.resolveApproval("shared_tc", approved = true)
            assertFalse(ambig.found)
            assertEquals("ambiguous_tool_call_id", ambig.conflict)
            assertFalse(decA.isCompleted)
            assertFalse(decB.isCompleted)

            // 2. Mismatched scope -> conflict scope_mismatch
            val mismatch = registry.resolveApproval("shared_tc", approved = true, sessionId = "sess_a", runId = "run_b")
            assertFalse(mismatch.found)
            assertEquals("scope_mismatch", mismatch.conflict)
            assertFalse(decA.isCompleted)
            assertFalse(decB.isCompleted)

            // 3. Scoped resolution for Session B resolves ONLY Session B
            val resB = registry.resolveApproval("shared_tc", approved = true, sessionId = "sess_b", runId = "run_b")
            assertTrue(resB.found)
            assertEquals("run_b", resB.runId)
            assertEquals("sess_b", resB.sessionId)
            assertTrue(decB.await().approved)
            assertFalse(decA.isCompleted)

            // 4. Now only Session A remains -> legacy unscoped call succeeds
            val resA = registry.resolveApproval("shared_tc", approved = false)
            assertTrue(resA.found)
            assertEquals("run_a", resA.runId)
            assertFalse(decA.await().approved)
        } finally {
            registry.close()
        }
    }

    @Test
    fun `Loopback POST approvals rejects non-boolean approved with HTTP 400`() {
        val dir = File(System.getProperty("java.io.tmpdir"), "osmat-android-appr-${System.nanoTime()}").apply { mkdirs() }
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = dir)
        val wire = PhoneDirectWireClient()
        val posix = EmbeddedPosixShell(dir)
        val server = LoopbackControlServer(requestedPort = 0, wireClient = wire, configStore = store, posixShell = posix)
        try {
            val port = server.start()
            for (badBody in listOf("{}", """{"approved":"true"}""", """{"approved":1}""", """{"decision":"approved"}""")) {
                val conn = (URL("http://127.0.0.1:$port/v1/approvals/appr_any").openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json")
                    outputStream.use { it.write(badBody.toByteArray(Charsets.UTF_8)) }
                }
                val code = conn.responseCode
                val body = (if (code >= 400) conn.errorStream else conn.inputStream).bufferedReader().use { it.readText() }
                assertEquals("Expected 400 for $badBody, got $code ($body)", 400, code)
                assertEquals("invalid_approval_payload", json.parseToJsonElement(body).jsonObject["error"]?.jsonPrimitive?.content)
            }
        } finally {
            server.stop()
            dir.deleteRecursively()
        }
    }
}
