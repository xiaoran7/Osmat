package dev.tanner.osmat

import dev.tanner.osmat.keepalive.AndroidDreams
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.LoopbackHttpCodec
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SecureConfigStore.StoredSessionMessage
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class AndroidDreamsTest {
    private class Wire : PhoneDirectWireClient() {
        val requests = CopyOnWriteArrayList<AgentWireRequest>()
        val started = CountDownLatch(1)
        var block: CountDownLatch? = null
        override fun streamAgentTurn(request: AgentWireRequest, onThinkingDelta: (String) -> Unit,
                                     onTextDelta: (String) -> Unit): AgentWireOutcome {
            requests.add(request)
            val dream = request.sessionId?.startsWith("dream-") == true
            if (dream) {
                started.countDown()
                block?.await(4, TimeUnit.SECONDS)
            }
            val output = if (dream) """{"summary":"设计系统","topics":[{"fact":"标题用深蓝","keys":["标题","heading"]}]}""" else "reply"
            return AgentWireOutcome(true, 200, request.protocol, text = output)
        }
    }

    private fun withStore(check: (SecureConfigStore, Wire, File) -> Unit) {
        val dir = Files.createTempDirectory("osmat-dream-").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = dir)
            store.saveGatewayConfig(apiBaseUrl = "https://example.org", apiKey = "test", defaultModel = "demo")
            store.appendStructuredMessages("sample", "demo", listOf(
                StoredSessionMessage("user", "标题用深蓝", thinking = "hidden"),
                StoredSessionMessage("assistant", "private reply"),
                StoredSessionMessage("user", "different endpoint", dreamEligible = false),
                StoredSessionMessage("user", "Bearer SensitiveExampleToken"),
            ))
            check(store, Wire(), File(dir, "workspace").apply { mkdirs() })
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun loopbackAndRunnerSharePrivateMemory() = withStore { store, wire, root ->
        val token = java.util.UUID.randomUUID().toString()
        fun server() = LoopbackControlServer(requestedPort = 0, configStore = store, wireClient = wire,
            posixShell = EmbeddedPosixShell(root), authToken = token)
        fun request(port: Int, body: String = "", path: String = "memory/dream", expected: Int = 200, auth: Boolean = true): String {
            val http = URL("http://127.0.0.1:$port/v1/$path").openConnection() as HttpURLConnection
            http.readTimeout = 5000
            if (auth) http.setRequestProperty("X-Osmat-Token", token)
            if (body.isNotBlank()) {
                http.doOutput = true
                http.setRequestProperty("Content-Type", "application/json")
                http.outputStream.use { it.write(body.toByteArray()) }
            }
            val code = http.responseCode
            val response = (if (code >= 400) http.errorStream else http.inputStream).bufferedReader().use { it.readText() }
            assertEquals(response, expected, code)
            return response
        }
        server().use {
            val port = it.start()
            request(port, auth = false, expected = 401)
            request(port, path = "memory/dream?workspacePath=foreign", expected = 403)
            assertTrue(request(port, """{"action":"run"}""").contains("设计系统"))
            val sent = wire.requests.single()
            assertTrue(sent.tools.isEmpty())
            val input = sent.messages.single().toString()
            assertTrue(input.contains("深蓝"))
            assertFalse(input.contains("private") || input.contains("hidden") || input.contains("Sensitive") || input.contains("endpoint"))
            assertTrue(request(port, """{"action":"run"}""").contains("no_new_turns"))
        }
        server().use {
            val port = it.start()
            assertTrue(request(port).contains("标题用深蓝"))
            request(port, """{"action":"edit","revision":0,"text":"stale"}""", expected = 409)
            val output = request(port, """{"sessionId":"new","prompt":"heading"}""", "runs/stream")
            assertTrue(output, output.contains("run_done"))
            assertTrue(wire.requests.last().messages.last().toString().contains("标题用深蓝"))
            assertFalse(store.getSession("new")!!.messages.first().content.contains("深蓝"))
            request(port, """{"action":"recall","revision":1,"recall":false}""")
            request(port, """{"sessionId":"off","prompt":"标题"}""", "runs/stream")
            assertFalse(wire.requests.last().messages.last().toString().contains("深蓝"))
            request(port, """{"action":"edit","revision":2,"text":""}""")
            assertTrue(request(port, """{"action":"run"}""").contains("no_new_turns"))
        }
    }

    @Test fun idleDreamCannotOverwriteAnEdit() = withStore { store, wire, root ->
        AndroidDreams(store, wire, root, { false }, { _, _ -> emptyList() }, idleMs = 30).use { dreams ->
            fun update(body: String) = dreams.handle(LoopbackHttpCodec.ParsedHttpRequest("POST", "/v1/memory/dream",
                emptyMap(), emptyMap(), body))
            wire.block = CountDownLatch(1)
            assertEquals(200, update("""{"action":"automatic","automatic":true,"revision":0}""").first)
            repeat(3) { dreams.schedule("demo") }
            assertTrue(wire.started.await(3, TimeUnit.SECONDS))
            assertEquals(409, update("""{"action":"run"}""").first)
            assertEquals(200, update("""{"action":"edit","text":"manual","revision":1}""").first)
            wire.block!!.countDown()
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
            while (update("""{"action":"run"}""").first == 409 && System.nanoTime() < deadline) Thread.sleep(10)
            assertTrue(dreams.context("heading").contains("manual"))
            assertEquals(1, wire.requests.size)
        }
    }
}
