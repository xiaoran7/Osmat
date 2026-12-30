package dev.tanner.osmat

import dev.tanner.osmat.keepalive.AndroidRunRegistry
import dev.tanner.osmat.keepalive.ApprovalActionReceiver
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.privilege.ShizukuBinderManager
import dev.tanner.osmat.privilege.ShizukuController
import dev.tanner.osmat.privilege.ShizukuStepExecutor
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * End-to-end parity regression suite for Osmat Android Edge v2.6.5 on-device Agent:
 * Gemini v1beta + 4-protocol multimodal & thinking replay, pre-first-delta retry, lossless
 * structured cross-turn persistence & dangling-call repair, session PATCH/truncate/branch/export,
 * detached AndroidRunRegistry replay/abort/steer, HITL approvals, 25-turn cap, compaction & overflow.
 *
 * Author: Tanner
 */
class AndroidAgentV265ParityTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun acceptsSmallImagesInTheSameOrderAsTheComposer() {
        val images = JsonArray(List(24) { index ->
            buildJsonObject {
                put("name", "$index.png")
                put("mediaType", "image/png")
                put("dataBase64", "AQ==")
            }
        })
        assertEquals(List(24) { "$it.png" }, OnDeviceAgentHelpers.sanitizeIncomingImages(images).map { it.name })
    }

    @Test
    fun fourProtocolPayloadsGeminiSseThinkingSignaturesAndMultimodalImages() {
        assertEquals(PhoneDirectWireClient.WireProtocol.GEMINI, PhoneDirectWireClient.WireProtocol.resolveEffectiveProtocol("", "https://generativelanguage.googleapis.com"))
        assertEquals(PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS, PhoneDirectWireClient.WireProtocol.resolveEffectiveProtocol("", "https://generativelanguage.googleapis.com/v1beta/openai"))
        assertEquals(
            "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
            dev.tanner.osmat.keepalive.PhoneWireGeminiAndPayloads.resolveTargetUrl(
                "https://generativelanguage.googleapis.com/v1beta/openai",
                PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                "gemini-2.5-pro",
            ),
        )
        assertEquals(PhoneDirectWireClient.WireProtocol.MESSAGES, PhoneDirectWireClient.WireProtocol.resolveEffectiveProtocol("", "https://api.anthropic.com"))
        assertEquals(PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS, PhoneDirectWireClient.WireProtocol.resolveEffectiveProtocol("chat_completions", "http://127.0.0.1:3425"))

        val wire = PhoneDirectWireClient()
        val sampleImg = PhoneDirectWireClient.WireImageAttachment("image/png", "iVBORw0KGgoAAAANSUhEUg==", "shot.png")
        val toolSpec = PhoneDirectWireClient.AgentToolSpec(
            "ping_box", "Ping empty schema",
            Json.parseToJsonElement("""{"type":"object","additionalProperties":false,"${"$"}schema":"http://json-schema.org/draft-07/schema#","properties":{"opt":{"type":"string","default":"x"}}}""").jsonObject,
        )
        val emptyObjSpec = PhoneDirectWireClient.AgentToolSpec("zero_args", "No params", Json.parseToJsonElement("""{"type":"object","properties":{}}""").jsonObject)
        val msgs = listOf(
            PhoneDirectWireClient.AgentMessage.User("Analyze image", images = listOf(sampleImg)),
            PhoneDirectWireClient.AgentMessage.Assistant(
                content = "Checking",
                toolCalls = listOf(PhoneDirectWireClient.AgentToolCall("tc_1", "ping_box", """{"opt":"a"}""", buildJsonObject { put("opt", "a") })),
                thinkingBlocks = listOf(
                    PhoneDirectWireClient.AgentThinkingBlock(thinking = "deep step", signature = "sig_abc"),
                    PhoneDirectWireClient.AgentThinkingBlock(thinking = "gemini step", thoughtSignature = "sig_gemini"),
                    PhoneDirectWireClient.AgentThinkingBlock(redactedData = "redacted_blob"),
                ),
                reasoningContent = "openai reasoning chain",
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult("tc_1", """{"ok":true}""", toolName = "ping_box", images = listOf(sampleImg)),
        )

        // 1. Native Gemini payload: inlineData, sanitized schema, _note on empty object
        val geminiRaw = wire.buildAgentPayload(PhoneDirectWireClient.AgentWireRequest(
            "https://generativelanguage.googleapis.com", "k", "google/gemini-2.5-pro", "System prompt",
            msgs, listOf(toolSpec, emptyObjSpec), PhoneDirectWireClient.WireProtocol.GEMINI, reasoningEffort = "high",
        ))
        assertTrue(geminiRaw.contains("\"inlineData\"") && geminiRaw.contains("\"functionCall\"") && geminiRaw.contains("\"functionResponse\"") && geminiRaw.contains("\"_note\""))
        assertTrue(geminiRaw.contains("\"thoughtSignature\":\"sig_gemini\""))
        assertFalse(geminiRaw.contains("\"thoughtSignature\":\"sig_abc\""))
        assertFalse(geminiRaw.contains("\"additionalProperties\"") || geminiRaw.contains("\"\$schema\"") || geminiRaw.contains("\"default\""))

        // 2. Anthropic payload: image block + thinking/signature + redacted_thinking replay
        val anthropicRaw = wire.buildAgentPayload(PhoneDirectWireClient.AgentWireRequest(
            "https://api.anthropic.com", "k", "anthropic/claude-sonnet-4-5", "System",
            msgs, listOf(toolSpec), PhoneDirectWireClient.WireProtocol.MESSAGES, reasoningEffort = "medium",
        ))
        assertTrue(anthropicRaw.contains("\"signature\":\"sig_abc\"") && anthropicRaw.contains("\"redacted_thinking\"") && anthropicRaw.contains("\"media_type\":\"image/png\""))
        assertFalse(anthropicRaw.contains("sig_gemini"))

        // 3. OpenAI Chat Completions & Responses payloads: reasoning_content + image_url / input_image
        val chatRaw = wire.buildAgentPayload(
            PhoneDirectWireClient.AgentWireRequest(
                baseUrl = "http://127.0.0.1:3425",
                apiKey = "k",
                modelId = "openai/o3-mini",
                messages = msgs,
                protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
            ),
        )
        assertTrue(chatRaw.contains("\"reasoning_content\":\"openai reasoning chain\""))
        assertTrue(chatRaw.contains("data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=="))

        val respRaw = wire.buildAgentPayload(
            PhoneDirectWireClient.AgentWireRequest(
                baseUrl = "http://127.0.0.1:3425",
                apiKey = "k",
                modelId = "openai/gpt-5",
                messages = msgs,
                protocol = PhoneDirectWireClient.WireProtocol.RESPONSES,
            ),
        )
        assertTrue(respRaw.contains("\"input_image\""))

        // 4. Gemini SSE parsing: thought, text, functionCall, usageMetadata, finishReason=MAX_TOKENS
        val geminiSse = listOf(
            """data: {"candidates":[{"content":{"parts":[{"text":"plan...","thought":true},{"text":"Hello "},{"functionCall":{"name":"exec_shell","args":{"command":"pwd"}}}]}}]}""",
            """data: {"candidates":[{"content":{"parts":[{"text":"world"}]},"finishReason":"MAX_TOKENS"}],"usageMetadata":{"promptTokenCount":120,"candidatesTokenCount":45,"cachedContentTokenCount":30}}""",
        ).joinToString("\n\n") + "\n\n"
        val gOut = wire.parseSsePayloadForTest(geminiSse, PhoneDirectWireClient.WireProtocol.GEMINI)
        assertTrue(gOut.ok)
        assertEquals("plan...", gOut.thinking)
        assertEquals("Hello world", gOut.text)
        assertEquals(1, gOut.toolCalls.size)
        assertEquals("exec_shell", gOut.toolCalls[0].name)
        assertEquals("length", gOut.stopReason)
        assertEquals(120, gOut.usage.inputTokens)
        assertEquals(45, gOut.usage.outputTokens)
        assertEquals(30, gOut.usage.cacheReadTokens)

        // 5. Anthropic SSE parsing: thinking + signature_delta + redacted_thinking + usage
        val anthSse = listOf(
            "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":80,\"cache_read_input_tokens\":20,\"cache_creation_input_tokens\":10}}}",
            """data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}""",
            """data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"step1"}}""",
            """data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_xyz"}}""",
            """data: {"type":"content_block_stop","index":0}""",
            """data: {"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"red_1"}}""",
            """data: {"type":"content_block_stop","index":1}""",
            """data: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"done"}}""",
            """data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":15}}""",
        ).joinToString("\n\n") + "\n\n"
        val aOut = wire.parseSsePayloadForTest(anthSse, PhoneDirectWireClient.WireProtocol.MESSAGES)
        assertTrue(aOut.ok)
        assertEquals(2, aOut.thinkingBlocks.size)
        assertEquals("sig_xyz", aOut.thinkingBlocks[0].signature)
        assertEquals("red_1", aOut.thinkingBlocks[1].redactedData)
        assertEquals(80, aOut.usage.inputTokens)
        assertEquals(15, aOut.usage.outputTokens)
        assertEquals(20, aOut.usage.cacheReadTokens)
    }

    @Test
    fun retriesTransient503BeforeFirstDeltaAndSucceedsOnSecondAttempt() {
        val attempts = AtomicInteger(0)
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val port = server.localPort
        val worker = Thread {
            try {
                while (!server.isClosed && attempts.get() < 2) {
                    val sock = server.accept()
                    sock.use { s ->
                        val reader = BufferedReader(InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8))
                        var contentLen = 0
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.isEmpty()) break
                            if (line.startsWith("Content-Length:", ignoreCase = true)) {
                                contentLen = line.substringAfter(':').trim().toIntOrNull() ?: 0
                            }
                        }
                        if (contentLen > 0) {
                            val buf = CharArray(contentLen)
                            var r = 0
                            while (r < contentLen) {
                                val n = reader.read(buf, r, contentLen - r)
                                if (n <= 0) break
                                r += n
                            }
                        }
                        val n = attempts.incrementAndGet()
                        val resp = if (n == 1) {
                            "HTTP/1.1 503 Service Unavailable\r\nRetry-After: 0.1\r\nContent-Length: 11\r\nConnection: close\r\n\r\noverloaded!"
                        } else {
                            val sse = "data: {\"choices\":[{\"delta\":{\"content\":\"recovered-ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
                            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${sse.toByteArray().size}\r\nConnection: close\r\n\r\n$sse"
                        }
                        s.getOutputStream().write(resp.toByteArray(StandardCharsets.UTF_8))
                        s.getOutputStream().flush()
                    }
                }
            } catch (_: Exception) {
                // server closed
            }
        }.apply { isDaemon = true; start() }

        try {
            val wire = PhoneDirectWireClient(connectTimeoutMs = 3_000, readTimeoutMs = 5_000)
            val outcome = wire.streamAgentTurn(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "http://127.0.0.1:$port",
                    apiKey = "",
                    modelId = "test/model",
                    messages = listOf(PhoneDirectWireClient.AgentMessage.User("hi")),
                    protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                ),
            )
            assertTrue("Should recover after transient 503: ${outcome.errorMessage}", outcome.ok)
            assertEquals("recovered-ok", outcome.text)
            assertEquals(2, attempts.get())
        } finally {
            runCatching { server.close() }
            worker.join(1_000)
        }
    }

    @Test
    fun losslessCrossTurnRehydrationDanglingRepairAndScreenshotExtraction() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-parity-rehydrate-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:3425", defaultModel = "test/m1")
        val posix = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"))

        val fakePngBytes = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4)
        val fakeJpgBytes = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte(), 5, 6, 7, 8)
        val shotCounter = AtomicInteger(0)
        val shizukuController = ShizukuController().also { ctrl ->
            val kp = KeyPairGenerator.getInstance("EC").apply {
                initialize(ECGenParameterSpec("secp256r1"))
            }.generateKeyPair()
            val challenge = ctrl.issueArmChallenge()
            val sig = Signature.getInstance("SHA256withECDSA").run {
                initSign(kp.private)
                update(challenge.challengeBytes)
                sign()
            }
            assertTrue(ctrl.armWithVerifiedSignature(sig, challenge.challengeBytes, kp.public))
        }
        val fakeShizuku = ShizukuStepExecutor(
            context = null,
            backend = object : ShizukuStepExecutor.StepBackend {
                override fun refreshStatus() = ShizukuBinderManager.ShizukuStatusSnapshot(
                    installed = true, binderAlive = true, version = 13, uid = 2000, privilegeMode = "adb_shell",
                    permissionGranted = true, serviceBound = true, armed = true, armMode = "test",
                    keyguardLocked = false, virtualDisplayId = null, lastError = null,
                )
                override suspend fun dumpUiXml(displayId: Int) = ShizukuBinderManager.ShizukuXmlDumpResult(
                    xml = """<hierarchy><node text="Home" package="com.demo" bounds="[0,0][100,100]" clickable="true"/></hierarchy>""",
                )
                override suspend fun captureScreenshotBytes(displayId: Int) =
                    if (shotCounter.incrementAndGet() == 1) fakePngBytes else fakeJpgBytes
                override suspend fun exec(argv: List<String>, timeoutMs: Long, idempotent: Boolean) =
                    if (argv.firstOrNull() == "dumpsys") {
                        ShizukuBinderManager.ShizukuExecResult(
                            0,
                            stdout = "Display #0 (type BUILT_IN):\n  topResumedActivity=ActivityRecord{11a u0 com.demo/.MainActivity t10}",
                        )
                    } else {
                        ShizukuBinderManager.ShizukuExecResult(0, stdout = "")
                    }
                override suspend fun setClipboardText(text: String) = true
                override fun resolveLaunchComponent(query: String): Pair<String, String>? = null
                override fun displaySize(displayId: Int) = 1080 to 2400
            },
            controller = shizukuController,
        )

        val seenRequests = ArrayList<PhoneDirectWireClient.AgentWireRequest>()
        val wireCalls = AtomicInteger(0)
        val wire = object : PhoneDirectWireClient() {
            override fun streamAgentTurn(
                request: AgentWireRequest,
                onThinkingDelta: (String) -> Unit,
                onTextDelta: (String) -> Unit,
            ): AgentWireOutcome {
                seenRequests.add(request.copy(messages = request.messages.toList()))
                return when (wireCalls.incrementAndGet()) {
                    1 -> AgentWireOutcome(
                        ok = true, statusCode = 200, protocol = request.protocol, text = "Probing...",
                        toolCalls = listOf(
                            AgentToolCall("call_1", "exec_shell", """{"command":"printf 'KERNEL_TOKEN_9981'"}""", buildJsonObject { put("command", "printf 'KERNEL_TOKEN_9981'") }),
                            AgentToolCall("call_2", "phone_screen_observe", """{"include_screenshot":true}""", buildJsonObject { put("include_screenshot", true) }),
                        ),
                    )
                    2 -> AgentWireOutcome(
                        ok = true, statusCode = 200, protocol = request.protocol, text = "Second screen...",
                        toolCalls = listOf(
                            AgentToolCall("call_1", "phone_screen_observe", """{"include_screenshot":true}""", buildJsonObject { put("include_screenshot", true) }),
                        ),
                    )
                    3 -> AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "Done run 1.")
                    else -> AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "Recalled KERNEL_TOKEN_9981")
                }
            }
        }

        try {
            val runner = OnDeviceAgentRunner(null, wire, store, posix, fakeShizuku, null)
            val run1Events = ArrayList<Pair<String, String>>()
            val sum1 = runner.runStreaming(OnDeviceAgentRunner.AgentRunParams("r1", "s_mem", "Run checks")) { e, d -> run1Events.add(e to d) }
            assertTrue(sum1.ok)

            // Verify screenshot extraction: Turn 2 had PNG attached; Turn 3 cleared Turn 2's PNG and attached only JPEG!
            val reqTurn2Tools = seenRequests[1].messages.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>()
            val firstObs = reqTurn2Tools.first { it.toolName == "phone_screen_observe" }
            assertEquals(1, firstObs.images.size)
            assertEquals("image/png", firstObs.images[0].mediaType)
            assertFalse(firstObs.content.contains(Base64.getEncoder().encodeToString(fakePngBytes)))

            val reqTurn3Obs = seenRequests[2].messages.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>().filter { it.toolName == "phone_screen_observe" }
            assertEquals(2, reqTurn3Obs.size)
            assertTrue("Older screenshot image must be evicted", reqTurn3Obs[0].images.isEmpty())
            assertEquals("image/jpeg", reqTurn3Obs[1].images.first().mediaType)

            // Verify run_done.text only carries final turn text (no Turn 1 preamble duplication)
            val runDoneJson = json.parseToJsonElement(run1Events.last { it.first == "run_done" }.second).jsonObject
            assertEquals("Done run 1.", runDoneJson["text"]?.jsonPrimitive?.content)

            // Verify persisted entries form a single linear parentId chain covering parallel tool_calls + tool_results
            val persistedEntries = store.getSession("s_mem")!!.toJson()["entries"]!!.jsonArray.map { it.jsonObject }
            val byId = persistedEntries.associateBy { it["id"]!!.jsonPrimitive.content }
            val visited = LinkedHashSet<String>()
            var curId: String? = persistedEntries.last()["id"]!!.jsonPrimitive.content
            while (curId != null && visited.add(curId)) {
                val p = byId[curId]?.get("parentId")
                curId = if (p == null || p is JsonNull) null else p.jsonPrimitive.content
            }
            assertEquals("Linear parentId chain must cover every entry without dropping parallel tool_result", persistedEntries.size, visited.size)
            assertEquals(3, persistedEntries.count { it["kind"]?.jsonPrimitive?.content == "tool_result" })

            // Verify Turn 2 in same session receives full ToolResult(KERNEL_TOKEN_9981) without calling tools!
            val sum2 = runner.runStreaming(OnDeviceAgentRunner.AgentRunParams("r2", "s_mem", "What was the token?")) { _, _ -> }
            assertTrue(sum2.ok)
            val rehydratedTools = seenRequests[3].messages.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>()
            assertTrue("Cross-turn history must retain raw exec_shell stdout", rehydratedTools.any { it.content.contains("KERNEL_TOKEN_9981") })

            // Verify dangling tool_call repair on rehydration
            val danglingList = listOf(
                SecureConfigStore.StoredSessionMessage("user", "crash test", 1L, "e1"),
                SecureConfigStore.StoredSessionMessage("assistant", "", 2L, "e2", toolCalls = listOf(SecureConfigStore.StoredToolCall("orphan_1", "exec_shell", "{}"))),
            )
            val repaired = OnDeviceAgentHelpers.rehydrateConversation(danglingList)
            val synth = repaired.messages.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>()
            assertEquals(1, synth.size)
            assertEquals("orphan_1", synth[0].toolCallId)
            assertTrue(synth[0].isError)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun emptySteerDrainClosesAdmissionOnlyWhenTheRunCanFinish() = runBlocking {
        AndroidRunRegistry().use { registry ->
            val ready = kotlinx.coroutines.CompletableDeferred<AndroidRunRegistry.RunHandle>()
            val finish = kotlinx.coroutines.CompletableDeferred<Unit>()
            val id = registry.startDetachedRun("r", "s") { handle ->
                ready.complete(handle)
                finish.await()
            }
            try {
                val handle = kotlinx.coroutines.withTimeout(5_000L) { ready.await() }
                val message = PhoneDirectWireClient.AgentMessage.User("follow-up")
                val boundary = AndroidRunRegistry.SteerBoundary.FINISH_IF_EMPTY
                assertTrue(handle.drainSteer(AndroidRunRegistry.SteerBoundary.NEXT_TURN).isEmpty())
                assertEquals(AndroidRunRegistry.SteerStatus.QUEUED, registry.enqueueSteer(id, message).first)
                assertEquals(listOf(message), handle.drainSteer(boundary))
                assertEquals(AndroidRunRegistry.SteerStatus.QUEUED, registry.enqueueSteer(id, message).first)
                assertEquals(listOf(message), handle.drainSteer(boundary))
                assertTrue(handle.drainSteer(boundary).isEmpty())
                assertEquals(AndroidRunRegistry.SteerStatus.CLOSED, registry.enqueueSteer(id, message).first)
            } finally {
                finish.complete(Unit)
            }
        }
    }

    @Test
    fun sessionRoutesDetachedReplayAbortSteerAndInteractiveApprovalFlow() {
        val tempRoot = Files.createTempDirectory("osmat-parity-http-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:3425", defaultModel = "test/m1")
        val posix = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"))

        val mode = AtomicReference("steer")
        val turnGate = CountDownLatch(1)
        val allowTurn2 = CountDownLatch(1)
        val finalTurnEntered = CountDownLatch(1)
        val allowFinish = CountDownLatch(1)
        val abortHookRegistered = CountDownLatch(1)
        val abortHookCalled = AtomicBoolean(false)
        val turnCount = AtomicInteger(0)

        val wire = object : PhoneDirectWireClient() {
            override fun streamAgentTurn(
                request: AgentWireRequest,
                onThinkingDelta: (String) -> Unit,
                onTextDelta: (String) -> Unit,
            ): AgentWireOutcome {
                val t = turnCount.incrementAndGet()
                return when (mode.get()) {
                    "steer" -> if (t == 1) {
                        turnGate.countDown()
                        allowTurn2.await(5, TimeUnit.SECONDS)
                        AgentWireOutcome(
                            ok = true, statusCode = 200, protocol = request.protocol, text = "Step 1",
                            toolCalls = listOf(AgentToolCall("c1", "exec_shell", """{"command":"echo detached_ok"}""", buildJsonObject { put("command", "echo detached_ok") })),
                        )
                    } else {
                        finalTurnEntered.countDown()
                        allowFinish.await(5, TimeUnit.SECONDS)
                        val sawSteer = request.messages.filterIsInstance<AgentMessage.User>().singleOrNull { it.content == "STEER_NOW" }
                            ?.images?.singleOrNull()?.dataBase64 == "aW1n"
                        AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = if (sawSteer) "STEER_APPLIED_OK" else "NO_STEER")
                    }
                    "abort" -> {
                        val abortLatch = CountDownLatch(1)
                        request.onAbortableConnection?.invoke {
                            abortHookCalled.set(true)
                            abortLatch.countDown()
                        }
                        abortHookRegistered.countDown()
                        abortLatch.await(5, TimeUnit.SECONDS)
                        AgentWireOutcome(ok = false, statusCode = 0, protocol = request.protocol, errorMessage = "aborted")
                    }
                    else -> if (t == 1) {
                        AgentWireOutcome(
                            ok = true, statusCode = 200, protocol = request.protocol, text = "Need approval",
                            toolCalls = listOf(AgentToolCall("appr_call", "exec_shell", """{"command":"rm -rf ./nonexistent_test_dir && echo APPROVED_RAN"}""", buildJsonObject { put("command", "rm -rf ./nonexistent_test_dir && echo APPROVED_RAN") })),
                        )
                    } else {
                        val sawRan = request.messages.filterIsInstance<AgentMessage.ToolResult>().any { it.content.contains("APPROVED_RAN") }
                        AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = if (sawRan) "APPROVAL_FLOW_OK" else "APPROVAL_BLOCKED")
                    }
                }
            }
        }

        try {
            LoopbackControlServer(requestedPort = 0, wireClient = wire, configStore = store, posixShell = posix).use { server ->
                val port = server.start()

                // 1. Detached run + GET /v1/runs/active + POST /steer + GET /v1/runs/:id/events?after=
                val (runId, firstSeq) = startDetachedAndDisconnect(port, """{"prompt":"Start long task","sessionId":"s_det","maxTurns":2}""")
                assertTrue(runId.isNotBlank())
                assertTrue(turnGate.await(5, TimeUnit.SECONDS))

                val (actCode, actBody) = httpReq(port, "GET", "/v1/runs/active?sessionId=s_det")
                assertEquals(200, actCode)
                assertTrue(actBody.contains(runId))

                val steerUrl = "/v1/runs/$runId/steer"
                assertEquals(400, httpReq(port, "POST", steerUrl, """{"text":"skip","images":[{}]}""").first)
                val (steerCode, _) = httpReq(port, "POST", steerUrl, """{"steerId":"q_live","text":"STEER_NOW","images":[{"mediaType":"image/png","dataBase64":"aW1n"}]}""")
                assertEquals(200, steerCode)
                allowTurn2.countDown()
                try {
                    assertTrue(finalTurnEntered.await(5, TimeUnit.SECONDS))
                    val (lateCode, lateBody) = httpReq(port, "POST", steerUrl, """{"text":"STEER_TOO_LATE"}""")
                    assertEquals(409, lateCode)
                    assertTrue(lateBody.contains("steer_closed"))
                } finally {
                    allowFinish.countDown()
                }

                val (repCode, repSse) = httpReq(port, "GET", "/v1/runs/$runId/events?after=$firstSeq")
                assertEquals(200, repCode)
                assertTrue("Replay must include steer_applied", repSse.contains("event: steer_applied"))
                assertEquals(1, repSse.split("\"steerIds\":[\"q_live\"]").size - 1)
                assertTrue("Replay must include tool_output_delta", repSse.contains("event: tool_output_delta"))
                assertTrue("Replay must finish with STEER_APPLIED_OK", repSse.contains("STEER_APPLIED_OK"))

                // 2. Session PATCH, branch, export, truncate
                val (pCode, pBody) = httpReq(port, "PATCH", "/v1/sessions/s_det", """{"title":"Renamed","pinned":true,"modelId":"test/m2"}""")
                assertEquals(200, pCode)
                assertTrue(pBody.contains("\"title\":\"Renamed\"") && pBody.contains("\"pinned\":true") && pBody.contains("\"modelId\":\"test/m2\""))

                val firstEntryId = json.parseToJsonElement(pBody).jsonObject["session"]!!.jsonObject["entries"]!!.jsonArray[0].jsonObject["id"]!!.jsonPrimitive.content
                val (brCode, brBody) = httpReq(port, "POST", "/v1/sessions/s_det/branch", """{"entryId":"$firstEntryId","newTitle":"Branched"}""")
                assertEquals(200, brCode)
                assertTrue(brBody.contains("\"title\":\"Branched\""))

                val (expCode, expBody) = httpReq(port, "GET", "/v1/sessions/s_det/export")
                assertEquals(200, expCode)
                assertTrue(expBody.contains("\"markdown\"") && expBody.contains("Renamed"))

                val (trCode, trBody) = httpReq(port, "POST", "/v1/sessions/s_det/truncate", """{"keepCount":1}""")
                assertEquals(200, trCode)
                assertEquals(1, json.parseToJsonElement(trBody).jsonObject["session"]!!.jsonObject["messageCount"]!!.jsonPrimitive.intOrNull)

                // 3. Interactive HITL approval via POST /v1/approvals/:id + ApprovalActionReceiver lockscreen guard
                mode.set("approval")
                turnCount.set(0)
                val (apprRunId, _) = startDetachedAndDisconnect(port, """{"prompt":"Clean temp","sessionId":"s_appr","permissionPolicy":"balanced"}""")
                var approvalId = ""
                val waitDeadline = System.currentTimeMillis() + 5_000
                while (approvalId.isEmpty() && System.currentTimeMillis() < waitDeadline) {
                    val (_, aBody) = httpReq(port, "GET", "/v1/runs/active?sessionId=s_appr")
                    val activeObj = json.parseToJsonElement(aBody).jsonObject["active"]
                    val pending = (activeObj as? JsonObject)?.get("pendingApproval") as? JsonObject
                    approvalId = pending?.get("approvalId")?.jsonPrimitive?.content.orEmpty()
                    if (approvalId.isEmpty()) Thread.sleep(25)
                }
                assertTrue("Pending approval must be advertised in /v1/runs/active", approvalId.isNotBlank())
                assertTrue(ApprovalActionReceiver.shouldBlockApprovalWhileLocked(ApprovalActionReceiver.ACTION_APPROVE, true))
                assertFalse(ApprovalActionReceiver.shouldBlockApprovalWhileLocked(ApprovalActionReceiver.ACTION_APPROVE, false))

                val (resApprCode, resApprBody) = httpReq(port, "POST", "/v1/approvals/$approvalId", """{"approved":true,"allowInSession":true}""")
                assertEquals(200, resApprCode)
                assertTrue(resApprBody.contains("\"resumed\":true"))

                val (_, apprSse) = httpReq(port, "GET", "/v1/runs/$apprRunId/events?after=0")
                assertTrue(apprSse.contains("event: approval_needed"))
                assertTrue(apprSse.contains("event: approval_resolved"))
                assertTrue(apprSse.contains("APPROVAL_FLOW_OK"))

                // 4. Real abort via POST /v1/runs/:id/abort triggers abort hook
                mode.set("abort")
                turnCount.set(0)
                val (abortRunId, _) = startDetachedAndDisconnect(port, """{"prompt":"Hang","sessionId":"s_abort"}""")
                assertTrue("Run must register its abort hook", abortHookRegistered.await(5, TimeUnit.SECONDS))
                val (abCode, abBody) = httpReq(port, "POST", "/v1/runs/$abortRunId/abort", "{}")
                assertEquals(200, abCode)
                assertTrue(abBody.contains("\"aborted\":true"))
                assertTrue("POST /v1/runs/:id/abort must fire connection abort hook", abortHookCalled.get())
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun enforces25TurnDefaultMaxTurnsErrorAndCompactionOverflowRecovery() = runBlocking {
        assertEquals(25, OnDeviceAgentRunner.DEFAULT_MAX_TURNS)

        val tempRoot = Files.createTempDirectory("osmat-parity-limits-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:3425", defaultModel = "test/m1")
        val posix = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"))

        // 1. Hitting maxTurns while still executing tools emits run_error(MAX_TURNS_EXCEEDED), NEVER run_done(ok=true)
        val stepNum = AtomicInteger(0)
        val infiniteToolWire = object : PhoneDirectWireClient() {
            override fun streamAgentTurn(request: AgentWireRequest, onThinkingDelta: (String) -> Unit, onTextDelta: (String) -> Unit): AgentWireOutcome {
                val n = stepNum.incrementAndGet()
                val preamble = if (n == 1) "Starting steps..." else ""
                if (preamble.isNotEmpty()) onTextDelta(preamble)
                return AgentWireOutcome(
                    ok = true, statusCode = 200, protocol = request.protocol, text = preamble,
                    toolCalls = listOf(AgentToolCall("c_$n", "exec_shell", """{"command":"echo step_$n"}""", buildJsonObject { put("command", "echo step_$n") })),
                )
            }
        }
        try {
            val runner = OnDeviceAgentRunner(null, infiniteToolWire, store, posix, null, null)
            val events = ArrayList<Pair<String, String>>()
            val summary = runner.runStreaming(OnDeviceAgentRunner.AgentRunParams("r_max", "s_max", "Run 5 steps", maxTurns = 3)) { e, d -> events.add(e to d) }
            assertFalse(summary.ok)
            assertEquals(3, summary.turns)
            assertTrue("Must emit run_error MAX_TURNS_EXCEEDED", events.any { it.first == "run_error" && it.second.contains("MAX_TURNS_EXCEEDED") })
            assertFalse("Must NEVER disguise truncation as run_done", events.any { it.first == "run_done" })

            // 2. 78% compaction helper folds old long tool outputs while preserving recent turns
            val bloated = ArrayList<PhoneDirectWireClient.AgentMessage>()
            for (i in 1..4) {
                bloated.add(PhoneDirectWireClient.AgentMessage.User("Turn $i"))
                bloated.add(PhoneDirectWireClient.AgentMessage.Assistant("Calling $i", toolCalls = listOf(PhoneDirectWireClient.AgentToolCall("tc_$i", "exec_shell", "{}", buildJsonObject {}))))
                bloated.add(PhoneDirectWireClient.AgentMessage.ToolResult("tc_$i", "X".repeat(2000), toolName = "exec_shell"))
            }
            val comp = OnDeviceAgentHelpers.compactConversation("sys", bloated, preserveRecentTurns = 1, aggressive = false)
            assertTrue(comp.compacted)
            assertTrue(comp.tokensAfter < comp.tokensBefore)

            // 3. HTTP 400 context_length_exceeded triggers overflow-recovery compaction and succeeds on retry
            store.appendStructuredMessages("s_max", "test/m1", listOf(
                SecureConfigStore.StoredSessionMessage("assistant", "Old results ".repeat(300)),
            ))
            val overflowCalls = AtomicInteger(0)
            val overflowWire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(request: AgentWireRequest, onThinkingDelta: (String) -> Unit, onTextDelta: (String) -> Unit): AgentWireOutcome {
                    return if (overflowCalls.incrementAndGet() == 1) {
                        AgentWireOutcome(ok = false, statusCode = 400, protocol = request.protocol, errorMessage = "context_length_exceeded: prompt is too long")
                    } else {
                        AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "Recovered after compaction")
                    }
                }
            }
            val ovEvents = ArrayList<Pair<String, String>>()
            val ovRunner = OnDeviceAgentRunner(null, overflowWire, store, posix, null, null)
            val ovSum = ovRunner.runStreaming(OnDeviceAgentRunner.AgentRunParams("r_ov", "s_max", "Continue")) { e, d -> ovEvents.add(e to d) }
            assertTrue(ovSum.ok)
            assertEquals(2, overflowCalls.get())
            assertTrue(ovEvents.any { it.first == "compaction_done" && it.second.contains("overflow-recovery") })
            assertTrue(ovEvents.any { it.first == "run_done" && it.second.contains("Recovered after compaction") })
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    private fun startDetachedAndDisconnect(port: Int, reqBody: String): Pair<String, Long> {
        Socket("127.0.0.1", port).use { s ->
            s.soTimeout = 5_000
            val bytes = reqBody.toByteArray(StandardCharsets.UTF_8)
            val rawReq = "POST /v1/runs/stream HTTP/1.1\r\nHost: 127.0.0.1:$port\r\n" +
                "Content-Type: application/json\r\nContent-Length: ${bytes.size}\r\n\r\n"
            s.getOutputStream().write(rawReq.toByteArray(StandardCharsets.UTF_8))
            s.getOutputStream().write(bytes)
            s.getOutputStream().flush()
            val reader = BufferedReader(InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8))
            var runId = ""
            while (true) {
                val line = reader.readLine() ?: break
                if (line.isEmpty()) break
                if (line.startsWith("X-Osmat-Run-Id:", ignoreCase = true)) {
                    runId = line.substringAfter(':').trim()
                }
            }
            var firstSeq = 0L
            while (true) {
                val line = reader.readLine() ?: break
                if (line.startsWith("id:")) firstSeq = line.substringAfter(':').trim().toLongOrNull() ?: 0L
                if (line.startsWith("data:")) break
            }
            return runId to firstSeq
        }
    }

    private fun httpReq(port: Int, method: String, path: String, body: String? = null): Pair<Int, String> {
        Socket(InetAddress.getByName("127.0.0.1"), port).use { sock ->
            sock.soTimeout = 10_000
            val bodyBytes = body?.toByteArray(StandardCharsets.UTF_8) ?: ByteArray(0)
            val req = buildString {
                append("$method $path HTTP/1.1\r\nHost: 127.0.0.1:$port\r\n")
                if (body != null) append("Content-Type: application/json; charset=utf-8\r\nContent-Length: ${bodyBytes.size}\r\n")
                append("Connection: close\r\n\r\n")
            }
            sock.getOutputStream().write(req.toByteArray(StandardCharsets.UTF_8))
            if (bodyBytes.isNotEmpty()) sock.getOutputStream().write(bodyBytes)
            sock.getOutputStream().flush()
            val raw = sock.getInputStream().readBytes().toString(StandardCharsets.UTF_8)
            val code = raw.lineSequence().firstOrNull()?.split(' ')?.getOrNull(1)?.toIntOrNull() ?: 0
            return code to raw.substringAfter("\r\n\r\n", "")
        }
    }
}
