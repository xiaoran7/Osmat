package dev.tanner.osmat

import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files

/**
 * Verifies Android loopback parity for `GET /v1/sessions/search` (routing precedence over
 * `/v1/sessions/:id`, case-insensitive title/body matching, entryId projection, and pagination).
 *
 * Author: Tanner
 */
class LoopbackSessionSearchTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun getSessionsSearchReturnsPaginatedCaseInsensitiveHitsInsteadOf404() {
        val tempRoot = Files.createTempDirectory("osmat-loopback-search-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            val now = System.currentTimeMillis()
            store.upsertSession(
                SecureConfigStore.StoredSessionRecord(
                    id = "sess-alpha",
                    title = "排查安卓回环搜索 404",
                    updatedAt = now - 10_000,
                    messages = listOf(
                        SecureConfigStore.StoredSessionMessage(
                            role = "user",
                            content = "安卓端请求 /v1/sessions/search 返回 404",
                            timestampMs = now - 20_000,
                            entryId = "entry-u1",
                        ),
                        SecureConfigStore.StoredSessionMessage(
                            role = "assistant",
                            content = "建议改用 SQLite FTS5 虚表承载全文检索，并在路由前置注册。",
                            timestampMs = now - 10_000,
                            entryId = "entry-a1",
                        ),
                    ),
                ),
            )
            store.upsertSession(
                SecureConfigStore.StoredSessionRecord(
                    id = "sess-beta",
                    title = "SQLite FTS5 标题命中测试",
                    updatedAt = now - 5_000,
                    messages = listOf(
                        SecureConfigStore.StoredSessionMessage(
                            role = "user",
                            content = "正文没有关键字，但标题包含目标短语",
                            timestampMs = now - 5_000,
                            entryId = "entry-b1",
                        ),
                    ),
                ),
            )

            LoopbackControlServer(
                requestedPort = 0,
                assetLoader = { null },
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                authToken = "search-secret",
            ).use { server ->
                val port = server.start()
                val headers = mapOf("X-Osmat-Token" to "search-secret")

                // 1. Basic case-insensitive search returns HTTP 200 (never 404 session_not_found)
                val (code1, body1) = rawGet(port, "/v1/sessions/search?q=sqlite+fts5&limit=20&offset=0", headers)
                assertEquals(200, code1)
                val obj1 = json.parseToJsonElement(body1).jsonObject
                assertEquals(true, obj1["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("sqlite fts5", obj1["query"]?.jsonPrimitive?.content)
                assertEquals(0, obj1["offset"]?.jsonPrimitive?.intOrNull)
                assertEquals(20, obj1["limit"]?.jsonPrimitive?.intOrNull)
                val hits1 = obj1["hits"]!!.jsonArray
                assertEquals(2, obj1["count"]?.jsonPrimitive?.intOrNull)
                assertEquals(2, hits1.size)

                // Verify message hit includes entryId and snippet, and title-only hit omits entryId
                val msgHit = hits1.first { it.jsonObject["sessionId"]?.jsonPrimitive?.content == "sess-alpha" }.jsonObject
                assertEquals("entry-a1", msgHit["entryId"]?.jsonPrimitive?.content)
                assertTrue(msgHit["snippet"]!!.jsonPrimitive.content.contains("SQLite FTS5"))

                val titleHit = hits1.first { it.jsonObject["sessionId"]?.jsonPrimitive?.content == "sess-beta" }.jsonObject
                assertFalse(titleHit.containsKey("entryId"))
                assertTrue(titleHit["snippet"]!!.jsonPrimitive.content.contains("SQLite FTS5"))

                // 2. Pagination with limit=1 and offset=1
                val (codePage2, bodyPage2) = rawGet(port, "/v1/sessions/search?q=sqlite+fts5&limit=1&offset=1", headers)
                assertEquals(200, codePage2)
                val objPage2 = json.parseToJsonElement(bodyPage2).jsonObject
                assertEquals(1, objPage2["count"]?.jsonPrimitive?.intOrNull)
                assertEquals(1, objPage2["offset"]?.jsonPrimitive?.intOrNull)
                assertEquals(1, objPage2["limit"]?.jsonPrimitive?.intOrNull)
                assertEquals(1, objPage2["hits"]!!.jsonArray.size)

                // 3. Regular /v1/sessions/:id route still works and returns 404 for unknown IDs
                val (codeUnknown, _) = rawGet(port, "/v1/sessions/does-not-exist", headers)
                assertEquals(404, codeUnknown)
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun getSessionsSearchExcludesArchivedByDefaultAndDeduplicatesMultiMatchSessions() {
        val tempRoot = Files.createTempDirectory("osmat-loopback-search-arch-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            val now = System.currentTimeMillis()
            store.upsertSession(
                SecureConfigStore.StoredSessionRecord(
                    id = "sess-active-heavy",
                    title = "多条命中活跃会话",
                    updatedAt = now - 5_000,
                    messages = (0 until 25).map { idx ->
                        SecureConfigStore.StoredSessionMessage(
                            role = if (idx % 2 == 0) "user" else "assistant",
                            content = "消息 #$idx 提及了 loopback-dedup 关键字",
                            timestampMs = now - 30_000 + idx * 500L,
                            entryId = "heavy-$idx",
                        )
                    },
                ),
            )
            store.upsertSession(
                SecureConfigStore.StoredSessionRecord(
                    id = "sess-active-second",
                    title = "第二条活跃会话",
                    updatedAt = now - 10_000,
                    messages = listOf(
                        SecureConfigStore.StoredSessionMessage(
                            role = "user",
                            content = "单条 loopback-dedup 记录",
                            timestampMs = now - 10_000,
                            entryId = "second-0",
                        ),
                    ),
                ),
            )
            store.upsertSession(
                SecureConfigStore.StoredSessionRecord(
                    id = "sess-archived-only",
                    title = "已归档会话",
                    updatedAt = now - 1_000,
                    archived = true,
                    messages = listOf(
                        SecureConfigStore.StoredSessionMessage(
                            role = "assistant",
                            content = "归档中的 loopback-dedup 记录",
                            timestampMs = now - 1_000,
                            entryId = "arch-0",
                        ),
                    ),
                ),
            )

            LoopbackControlServer(
                requestedPort = 0,
                assetLoader = { null },
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                authToken = "search-secret",
            ).use { server ->
                val port = server.start()
                val headers = mapOf("X-Osmat-Token" to "search-secret")

                // Default: archived excluded, heavy session deduplicated to 1 hit (newest message)
                val (codeDefault, bodyDefault) = rawGet(port, "/v1/sessions/search?q=loopback-dedup&limit=20&offset=0", headers)
                assertEquals(200, codeDefault)
                val defaultObj = json.parseToJsonElement(bodyDefault).jsonObject
                assertEquals(2, defaultObj["count"]?.jsonPrimitive?.intOrNull)
                val defaultIds = defaultObj["hits"]!!.jsonArray.map { it.jsonObject["sessionId"]!!.jsonPrimitive.content }
                assertEquals(listOf("sess-active-heavy", "sess-active-second"), defaultIds)
                assertEquals("heavy-24", defaultObj["hits"]!!.jsonArray[0].jsonObject["entryId"]?.jsonPrimitive?.content)

                // includeArchived=true includes archived session
                val (codeTrue, bodyTrue) = rawGet(port, "/v1/sessions/search?q=loopback-dedup&includeArchived=true", headers)
                assertEquals(200, codeTrue)
                val trueIds = json.parseToJsonElement(bodyTrue).jsonObject["hits"]!!.jsonArray
                    .map { it.jsonObject["sessionId"]!!.jsonPrimitive.content }
                assertEquals(listOf("sess-archived-only", "sess-active-heavy", "sess-active-second"), trueIds)

                // includeArchived=1 also includes archived session
                val (codeOne, bodyOne) = rawGet(port, "/v1/sessions/search?q=loopback-dedup&includeArchived=1", headers)
                assertEquals(200, codeOne)
                val oneIds = json.parseToJsonElement(bodyOne).jsonObject["hits"]!!.jsonArray
                    .map { it.jsonObject["sessionId"]!!.jsonPrimitive.content }
                assertEquals(listOf("sess-archived-only", "sess-active-heavy", "sess-active-second"), oneIds)
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun getSessionsSearchNormalizesWrappedLinesAndFullwidthSpaces() {
        val tempRoot = Files.createTempDirectory("osmat-loopback-search-ws-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            val now = System.currentTimeMillis()
            store.upsertSession(
                SecureConfigStore.StoredSessionRecord(
                    id = "sess-wrapped",
                    title = "跨行检索会话",
                    updatedAt = now - 2_000,
                    messages = listOf(
                        SecureConfigStore.StoredSessionMessage(
                            role = "assistant",
                            content = "回环搜索\n\t  多词\u3000匹配验证",
                            timestampMs = now - 2_000,
                            entryId = "entry-wrapped",
                        ),
                    ),
                ),
            )

            LoopbackControlServer(
                requestedPort = 0,
                assetLoader = { null },
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                authToken = "search-secret",
            ).use { server ->
                val port = server.start()
                val headers = mapOf("X-Osmat-Token" to "search-secret")

                // Fullwidth space (\u3000 = %E3%80%80) and repeated spaces match wrapped-line content
                val qFullwidth = java.net.URLEncoder.encode("回环搜索\u3000多词  匹配验证", StandardCharsets.UTF_8.name())
                val (codeHit, bodyHit) = rawGet(port, "/v1/sessions/search?q=$qFullwidth&limit=20&offset=0", headers)
                assertEquals(200, codeHit)
                val objHit = json.parseToJsonElement(bodyHit).jsonObject
                assertEquals(true, objHit["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(1, objHit["count"]?.jsonPrimitive?.intOrNull)
                val hit = objHit["hits"]!!.jsonArray.single().jsonObject
                assertEquals("sess-wrapped", hit["sessionId"]?.jsonPrimitive?.content)
                assertEquals("entry-wrapped", hit["entryId"]?.jsonPrimitive?.content)
                assertTrue(hit["snippet"]!!.jsonPrimitive.content.contains("回环搜索 多词 匹配验证"))

                // Fullwidth-space-only query returns 200 with 0 hits
                val qBlank = java.net.URLEncoder.encode("\u3000\u3000", StandardCharsets.UTF_8.name())
                val (codeBlank, bodyBlank) = rawGet(port, "/v1/sessions/search?q=$qBlank", headers)
                assertEquals(200, codeBlank)
                val objBlank = json.parseToJsonElement(bodyBlank).jsonObject
                assertEquals(true, objBlank["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(0, objBlank["count"]?.jsonPrimitive?.intOrNull)
                assertTrue(objBlank["hits"]!!.jsonArray.isEmpty())
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun getSessionsSearchSupportsFiltersMultiHitResultsAndRejectsInvalidParams() {
        val tempRoot = Files.createTempDirectory("osmat-loopback-search-filters-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            val baseTs = 1_760_000_000_000L
            store.upsertSession(
                SecureConfigStore.StoredSessionRecord(
                    id = "sess-filtered",
                    title = "筛选命中会话",
                    modelId = "gpt-5",
                    groupId = "grp-dev",
                    updatedAt = baseTs + 20_000L,
                    messages = listOf(
                        SecureConfigStore.StoredSessionMessage(
                            role = "user",
                            content = "first filter-probe user message",
                            timestampMs = baseTs + 10_000L,
                            entryId = "f-u1",
                        ),
                        SecureConfigStore.StoredSessionMessage(
                            role = "tool",
                            content = "second filter-probe tool output",
                            timestampMs = baseTs + 15_000L,
                            entryId = "f-t1",
                            toolName = "shell",
                        ),
                        SecureConfigStore.StoredSessionMessage(
                            role = "tool_result",
                            content = "third filter-probe tool_result output",
                            timestampMs = baseTs + 18_000L,
                            entryId = "f-t2",
                            toolName = "shell",
                        ),
                        SecureConfigStore.StoredSessionMessage(
                            role = "tool_call",
                            content = "fourth filter-probe tool_call payload",
                            timestampMs = baseTs + 20_000L,
                            entryId = "f-t3",
                            toolName = "shell",
                        ),
                    ),
                ),
            )
            store.upsertSession(
                SecureConfigStore.StoredSessionRecord(
                    id = "sess-title-suppressed",
                    title = "标题包含 filter-probe",
                    modelId = "gpt-5",
                    groupId = "grp-dev",
                    updatedAt = baseTs + 25_000L,
                    messages = listOf(
                        SecureConfigStore.StoredSessionMessage(
                            role = "user",
                            content = "正文无匹配词",
                            timestampMs = baseTs + 25_000L,
                            entryId = "ts-u1",
                        ),
                    ),
                ),
            )
            store.upsertSession(
                SecureConfigStore.StoredSessionRecord(
                    id = "sess-old-other",
                    title = "旧模型会话",
                    modelId = "claude-4",
                    groupId = "grp-other",
                    updatedAt = baseTs + 5_000L,
                    messages = listOf(
                        SecureConfigStore.StoredSessionMessage(
                            role = "tool_result",
                            content = "old filter-probe tool_result",
                            timestampMs = baseTs + 5_000L,
                            entryId = "old-t1",
                        ),
                    ),
                ),
            )

            LoopbackControlServer(
                requestedPort = 0,
                assetLoader = { null },
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                authToken = "search-secret",
            ).use { server ->
                val port = server.start()
                val headers = mapOf("X-Osmat-Token" to "search-secret")

                // 1. Combined filters + multi-hit + accepted workspacePath no-op + role-filtered title suppression
                val updatedAfterIso = java.net.URLEncoder.encode(
                    java.time.Instant.ofEpochMilli(baseTs + 15_000L).toString(),
                    StandardCharsets.UTF_8.name(),
                )
                val wsPath = java.net.URLEncoder.encode("/workspace/ignored-on-android", StandardCharsets.UTF_8.name())
                val (codeOk, bodyOk) = rawGet(
                    port,
                    "/v1/sessions/search?q=filter-probe&role=tool&groupId=grp-dev&modelId=gpt-5&updatedAfter=$updatedAfterIso&workspacePath=$wsPath&hitsPerSession=2",
                    headers,
                )
                assertEquals(200, codeOk)
                val objOk = json.parseToJsonElement(bodyOk).jsonObject
                assertEquals(true, objOk["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(1, objOk["count"]?.jsonPrimitive?.intOrNull)
                val hit = objOk["hits"]!!.jsonArray.single().jsonObject
                assertEquals("sess-filtered", hit["sessionId"]?.jsonPrimitive?.content)
                assertEquals("f-t3", hit["entryId"]?.jsonPrimitive?.content)
                assertEquals("tool_call", hit["role"]?.jsonPrimitive?.content)
                assertEquals(3, hit["matchCount"]?.jsonPrimitive?.intOrNull)
                val matches = hit["matches"]!!.jsonArray
                assertEquals(2, matches.size)
                assertEquals("f-t3", matches[0].jsonObject["entryId"]?.jsonPrimitive?.content)
                assertEquals("tool_call", matches[0].jsonObject["role"]?.jsonPrimitive?.content)
                assertEquals("f-t2", matches[1].jsonObject["entryId"]?.jsonPrimitive?.content)
                assertEquals("tool_result", matches[1].jsonObject["role"]?.jsonPrimitive?.content)

                // 2. Invalid query parameters return HTTP 400 with error=invalid_search_param
                val invalidQueries = listOf(
                    "/v1/sessions/search?q=filter-probe&role=system",
                    "/v1/sessions/search?q=filter-probe&updatedAfter=not-a-timestamp",
                    "/v1/sessions/search?q=filter-probe&includeArchived=maybe",
                    "/v1/sessions/search?q=filter-probe&hitsPerSession=0",
                    "/v1/sessions/search?q=filter-probe&hitsPerSession=21",
                    "/v1/sessions/search?q=filter-probe&hitsPerSession=1.5",
                )
                for (path in invalidQueries) {
                    val (codeErr, bodyErr) = rawGet(port, path, headers)
                    assertEquals("Expected HTTP 400 for $path", 400, codeErr)
                    val errObj = json.parseToJsonElement(bodyErr).jsonObject
                    assertEquals(false, errObj["ok"]?.jsonPrimitive?.booleanOrNull)
                    assertEquals("invalid_search_param", errObj["error"]?.jsonPrimitive?.content)
                    assertTrue(errObj["message"]?.jsonPrimitive?.content.orEmpty().isNotBlank())
                }
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    private fun rawGet(port: Int, path: String, headers: Map<String, String>): Pair<Int, String> {
        Socket().use { sock ->
            sock.connect(InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 3_000)
            sock.soTimeout = 3_000
            val req = buildString {
                append("GET ").append(path).append(" HTTP/1.1\r\n")
                append("Host: 127.0.0.1:").append(port).append("\r\n")
                append("Connection: close\r\n")
                headers.forEach { (k, v) -> append(k).append(": ").append(v).append("\r\n") }
                append("\r\n")
            }
            sock.getOutputStream().write(req.toByteArray(StandardCharsets.UTF_8))
            sock.getOutputStream().flush()
            val reader = BufferedReader(InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8))
            val statusLine = reader.readLine() ?: error("Empty HTTP response")
            val statusCode = statusLine.split(' ').getOrNull(1)?.toIntOrNull() ?: error("Bad status: $statusLine")
            while (true) {
                val line = reader.readLine() ?: break
                if (line.isEmpty()) break
            }
            val body = reader.readText()
            return statusCode to body
        }
    }
}
