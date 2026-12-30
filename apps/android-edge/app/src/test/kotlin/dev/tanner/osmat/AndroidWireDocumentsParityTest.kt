package dev.tanner.osmat

import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentMessage
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentWireOutcome
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentWireRequest
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.WireProtocol
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.WireTurnOutcome
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.WireTurnRequest
import dev.tanner.osmat.keepalive.PhoneWireDocuments
import dev.tanner.osmat.keepalive.WireDocumentAttachment
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.HttpURLConnection
import java.net.URI
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Unit tests verifying Android PDF document attachment parity with
 * `packages/plugins/src/wire-documents.ts` and `apps/server/src/product-run-stream.ts`:
 * - Native PDF blocks across Anthropic Messages, OpenAI Responses, and Gemini
 * - Extracted-text and omitted-document fallback on Chat Completions and non-native models
 * - `/v1/runs/stream`, `/v1/runs/{runId}/steer`, and `/v1/runs` document-only turns and validation
 *
 * Author: Tanner
 */
class AndroidWireDocumentsParityTest {

    private val wire = PhoneDirectWireClient()
    private val json = Json { ignoreUnknownKeys = true }
    private val validPdfBase64 = Base64.getEncoder().encodeToString("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF".toByteArray(StandardCharsets.ISO_8859_1))

    @Test
    fun serializesNativePdfBlocksAcrossAnthropicOpenAiResponsesAndGemini() {
        val doc = WireDocumentAttachment(
            mediaType = "application/pdf",
            dataBase64 = validPdfBase64,
            name = "spec.pdf",
            extractedText = "Section 1: Overview",
        )

        val anthropic = json.parseToJsonElement(
            wire.buildAgentPayload(
                AgentWireRequest(
                    baseUrl = "https://api.anthropic.com",
                    apiKey = "sk-test",
                    modelId = "claude-sonnet-4-5",
                    messages = listOf(AgentMessage.User("Summarize", documents = listOf(doc))),
                    protocol = WireProtocol.MESSAGES,
                ),
            ),
        ).jsonObject
        val anthropicBlocks = anthropic["messages"]!!.jsonArray[0].jsonObject["content"]!!.jsonArray
        assertEquals("text", anthropicBlocks[0].jsonObject["type"]!!.jsonPrimitive.content)
        val anthropicDoc = anthropicBlocks[1].jsonObject
        assertEquals("document", anthropicDoc["type"]!!.jsonPrimitive.content)
        assertEquals("spec.pdf", anthropicDoc["title"]!!.jsonPrimitive.content)
        val source = anthropicDoc["source"]!!.jsonObject
        assertEquals("base64", source["type"]!!.jsonPrimitive.content)
        assertEquals("application/pdf", source["media_type"]!!.jsonPrimitive.content)
        assertEquals(validPdfBase64, source["data"]!!.jsonPrimitive.content)

        val responses = json.parseToJsonElement(
            wire.buildAgentPayload(
                AgentWireRequest(
                    baseUrl = "https://api.openai.com",
                    apiKey = "sk-test",
                    modelId = "gpt-5",
                    messages = listOf(AgentMessage.User("Summarize", documents = listOf(doc))),
                    protocol = WireProtocol.RESPONSES,
                ),
            ),
        ).jsonObject
        val responsesInput = responses["input"]!!.jsonArray[0].jsonObject["content"]!!.jsonArray
        assertEquals("input_text", responsesInput[0].jsonObject["type"]!!.jsonPrimitive.content)
        val responsesDoc = responsesInput[1].jsonObject
        assertEquals("input_file", responsesDoc["type"]!!.jsonPrimitive.content)
        assertEquals("spec.pdf", responsesDoc["filename"]!!.jsonPrimitive.content)
        assertEquals("data:application/pdf;base64,$validPdfBase64", responsesDoc["file_data"]!!.jsonPrimitive.content)

        val gemini = json.parseToJsonElement(
            wire.buildAgentPayload(
                AgentWireRequest(
                    baseUrl = "https://generativelanguage.googleapis.com",
                    apiKey = "gm-test",
                    modelId = "gemini-2.5-pro",
                    messages = listOf(AgentMessage.User("Summarize", documents = listOf(doc))),
                    protocol = WireProtocol.GEMINI,
                ),
            ),
        ).jsonObject
        val geminiParts = gemini["contents"]!!.jsonArray[0].jsonObject["parts"]!!.jsonArray
        assertEquals("Summarize", geminiParts[0].jsonObject["text"]!!.jsonPrimitive.content)
        val inlineData = geminiParts[1].jsonObject["inlineData"]!!.jsonObject
        assertEquals("application/pdf", inlineData["mimeType"]!!.jsonPrimitive.content)
        assertEquals(validPdfBase64, inlineData["data"]!!.jsonPrimitive.content)
    }

    @Test
    fun fallsBackToExtractedTextOrOmittedNoticeOnChatCompletionsAndUnsupportedModels() {
        val docWithText = WireDocumentAttachment(
            mediaType = "application/pdf",
            dataBase64 = validPdfBase64,
            name = "report.pdf",
            extractedText = "Revenue grew 20%.",
        )
        val docWithoutText = WireDocumentAttachment(
            mediaType = "application/pdf",
            dataBase64 = validPdfBase64,
            name = "scan.pdf",
            extractedText = null,
        )

        val chat = json.parseToJsonElement(
            wire.buildAgentPayload(
                AgentWireRequest(
                    baseUrl = "https://api.openai.com",
                    apiKey = "sk-test",
                    modelId = "gpt-4o",
                    messages = listOf(AgentMessage.User("Read these", documents = listOf(docWithText, docWithoutText))),
                    protocol = WireProtocol.CHAT_COMPLETIONS,
                ),
            ),
        ).jsonObject
        val chatContent = chat["messages"]!!.jsonArray[0].jsonObject["content"]!!.jsonPrimitive.content
        assertTrue(chatContent.contains("Read these"))
        assertTrue(chatContent.contains("[Document: report.pdf]\nRevenue grew 20%."))
        assertTrue(chatContent.contains("[Document omitted: scan.pdf"))

        val responsesNoPdf = json.parseToJsonElement(
            wire.buildAgentPayload(
                AgentWireRequest(
                    baseUrl = "https://api.openai.com",
                    apiKey = "sk-test",
                    modelId = "gpt-4o",
                    messages = listOf(AgentMessage.User("", documents = listOf(docWithText))),
                    protocol = WireProtocol.RESPONSES,
                    supportsPdfInput = false,
                ),
            ),
        ).jsonObject
        val responsesFallback = responsesNoPdf["input"]!!.jsonPrimitive.content
        assertEquals("[Document: report.pdf]\nRevenue grew 20%.", responsesFallback)

        val anthropicNoPdf = json.parseToJsonElement(
            wire.buildAgentPayload(
                AgentWireRequest(
                    baseUrl = "https://api.anthropic.com",
                    apiKey = "sk-test",
                    modelId = "claude-sonnet-4-5",
                    messages = listOf(AgentMessage.User("Inspect", documents = listOf(docWithoutText))),
                    protocol = WireProtocol.MESSAGES,
                    supportsPdfInput = false,
                ),
            ),
        ).jsonObject
        val anthropicContent = anthropicNoPdf["messages"]!!.jsonArray[0].jsonObject["content"]!!
        val anthropicText = anthropicContent.jsonArray[0].jsonObject["text"]!!.jsonPrimitive.content
        assertTrue(anthropicText.contains("Inspect"))
        assertTrue(anthropicText.contains("[Document omitted: scan.pdf"))
        assertFalse(anthropicText.contains(validPdfBase64))
    }

    @Test
    fun loopbackRoutesAcceptDocumentOnlyRunsAndSteerAndRejectInvalidDocuments() {
        val tempRoot = Files.createTempDirectory("osmat-doc-routes-").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:3425", apiKey = "k", defaultModel = "claude-sonnet-4-5")
            val capturedAgent = CopyOnWriteArrayList<AgentWireRequest>()
            val capturedSingle = CopyOnWriteArrayList<WireTurnRequest>()
            val turnOneEntered = CountDownLatch(1)
            val allowTurnOneFinish = CountDownLatch(1)
            var turnIndex = 0

            val stubWire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    capturedAgent.add(request)
                    val current = ++turnIndex
                    if (request.sessionId == "sess-steer" && turnOneEntered.count > 0) {
                        turnOneEntered.countDown()
                        allowTurnOneFinish.await(5, TimeUnit.SECONDS)
                    }
                    onTextDelta("done-$current")
                    return AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "done-$current")
                }

                override fun streamTurn(request: WireTurnRequest, onDelta: (String) -> Unit): WireTurnOutcome {
                    capturedSingle.add(request)
                    onDelta("single-doc-ok")
                    return WireTurnOutcome(ok = true, statusCode = 200, protocol = request.protocol, fullText = "single-doc-ok")
                }
            }

            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                wireClient = stubWire,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
            ).use { server ->
                server.start()
                val base = "http://127.0.0.1:${server.boundPort}"
                val docJson = """{"mediaType":"application/pdf","dataBase64":"$validPdfBase64","name":"contract.pdf","extractedText":"Clause 1"}"""

                // 1. Invalid document (non-PDF header) returns HTTP 400 invalid_documents.
                val notPdfBase64 = Base64.getEncoder().encodeToString("hello world".toByteArray(StandardCharsets.UTF_8))
                val badDocRes = httpPost(
                    "$base/v1/runs/stream",
                    """{"prompt":"","documents":[{"mediaType":"application/pdf","dataBase64":"$notPdfBase64"}]}""",
                )
                assertEquals(400, badDocRes.first)
                assertTrue(badDocRes.second.contains("invalid_documents"))

                // 2. Document-only /v1/runs/stream succeeds with default document prompt and forwards attachment.
                val docOnlyRes = httpPost(
                    "$base/v1/runs/stream",
                    """{"sessionId":"sess-doc","prompt":"","documents":[$docJson]}""",
                )
                assertEquals(200, docOnlyRes.first)
                assertEquals(1, capturedAgent.size)
                val firstUser = capturedAgent[0].messages.last() as AgentMessage.User
                assertEquals(PhoneWireDocuments.DEFAULT_DOCUMENT_PROMPT, firstUser.content)
                assertEquals(1, firstUser.documents.size)
                assertEquals("contract.pdf", firstUser.documents[0].name)

                // 3. Document-only single-turn /v1/runs succeeds and forwards attachment.
                val singleDocRes = httpPost(
                    "$base/v1/runs",
                    """{"prompt":"","documents":[$docJson]}""",
                )
                assertEquals(200, singleDocRes.first)
                assertEquals(1, capturedSingle.size)
                assertEquals(PhoneWireDocuments.DEFAULT_DOCUMENT_PROMPT, capturedSingle[0].prompt)
                assertEquals(1, capturedSingle[0].documents.size)

                // 4. Document-only /v1/runs/{runId}/steer succeeds while run is active and delivers PDF on next turn.
                val steerRunId = "run-steer-doc"
                val streamThread = Thread {
                    httpPost(
                        "$base/v1/runs/stream",
                        """{"runId":"$steerRunId","sessionId":"sess-steer","prompt":"initial","maxTurns":3}""",
                    )
                }
                streamThread.start()
                assertTrue("Initial turn must start", turnOneEntered.await(5, TimeUnit.SECONDS))

                val invalidSteer = httpPost(
                    "$base/v1/runs/$steerRunId/steer",
                    """{"message":"","documents":[{"mediaType":"text/plain","dataBase64":"$validPdfBase64"}]}""",
                )
                assertEquals(400, invalidSteer.first)
                assertTrue(invalidSteer.second.contains("invalid_documents"))

                val steerRes = httpPost(
                    "$base/v1/runs/$steerRunId/steer",
                    """{"message":"","documents":[$docJson]}""",
                )
                assertEquals(200, steerRes.first)
                allowTurnOneFinish.countDown()
                streamThread.join(5_000)

                val steerTurn = capturedAgent.last()
                val steeredUser = steerTurn.messages.filterIsInstance<AgentMessage.User>().last()
                assertEquals(PhoneWireDocuments.DEFAULT_DOCUMENT_PROMPT, steeredUser.content)
                assertEquals(1, steeredUser.documents.size)
                assertEquals("contract.pdf", steeredUser.documents[0].name)
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    private fun httpPost(url: String, body: String): Pair<Int, String> {
        val conn = URI.create(url).toURL().openConnection() as HttpURLConnection
        conn.requestMethod = "POST"
        conn.connectTimeout = 5_000
        conn.readTimeout = 10_000
        conn.doOutput = true
        conn.setRequestProperty("Content-Type", "application/json")
        conn.outputStream.use { it.write(body.toByteArray(StandardCharsets.UTF_8)) }
        val status = conn.responseCode
        val stream = if (status in 200..299) conn.inputStream else conn.errorStream
        val text = stream?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
        conn.disconnect()
        return status to text
    }
}
