package dev.tanner.osmat

import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SessionSearchSupport
import dev.tanner.osmat.security.SessionStoreSupport
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.charset.StandardCharsets

/**
 * Unit tests for [SessionSearchSupport]: one-hit-per-session deduplication, deterministic ordering,
 * archive filtering, bounded pagination, and surrogate/ZWJ-safe snippet extraction.
 *
 * Author: Tanner
 */
class SessionSearchSupportTest {

    @Test
    fun singleSessionWith25MatchingMessagesProducesOneHitAndNeverCrowdsOutOthers() {
        val baseTs = 1_760_000_000_000L
        val heavyMessages = (0 until 25).map { idx ->
            SecureConfigStore.StoredSessionMessage(
                role = if (idx % 2 == 0) "user" else "assistant",
                content = "第${idx}条重复日志：keyword-alpha 触发了增量同步检查",
                timestampMs = baseTs + idx * 1_000L,
                entryId = "heavy-entry-$idx",
            )
        }
        val sessions = buildList {
            add(
                SecureConfigStore.StoredSessionRecord(
                    id = "sess-heavy",
                    title = "高频命中会话",
                    updatedAt = baseTs + 500_000L,
                    messages = heavyMessages,
                ),
            )
            for (i in 1..19) {
                add(
                    SecureConfigStore.StoredSessionRecord(
                        id = "sess-other-%02d".format(i),
                        title = "其他活跃会话 $i",
                        updatedAt = baseTs + (200 - i) * 1_000L,
                        messages = listOf(
                            SecureConfigStore.StoredSessionMessage(
                                role = "user",
                                content = "会话 $i 中只出现一次 keyword-alpha",
                                timestampMs = baseTs + i * 1_000L,
                                entryId = "other-entry-$i",
                            ),
                        ),
                    ),
                )
            }
        }

        val hits = SessionSearchSupport.searchSessions(sessions, "keyword-alpha", limit = 20, offset = 0)
        assertEquals(20, hits.size)
        assertEquals(20, hits.map { it.sessionId }.toSet().size)
        assertEquals("sess-heavy", hits.first().sessionId)
        assertEquals("heavy-entry-24", hits.first().entryId)
        assertTrue(hits.first().snippet.contains("第24条重复日志"))

        // Delegating wrapper in SessionStoreSupport preserves identical behavior
        val delegated = SessionStoreSupport.searchSessions(sessions, "keyword-alpha", limit = 20, offset = 0)
        assertEquals(hits, delegated)
    }

    @Test
    fun archivedSessionsAreExcludedByDefaultAndIncludedWhenRequested() {
        val baseTs = 1_760_000_000_000L
        val sessions = listOf(
            SecureConfigStore.StoredSessionRecord(
                id = "sess-active",
                title = "活跃检索会话",
                updatedAt = baseTs + 10_000L,
                archived = false,
                messages = listOf(
                    SecureConfigStore.StoredSessionMessage(
                        role = "user",
                        content = "active needle match",
                        timestampMs = baseTs + 10_000L,
                        entryId = "e-active",
                    ),
                ),
            ),
            SecureConfigStore.StoredSessionRecord(
                id = "sess-archived",
                title = "归档检索会话",
                updatedAt = baseTs + 90_000L,
                archived = true,
                messages = listOf(
                    SecureConfigStore.StoredSessionMessage(
                        role = "assistant",
                        content = "archived needle match",
                        timestampMs = baseTs + 90_000L,
                        entryId = "e-archived",
                    ),
                ),
            ),
        )

        val defaultHits = SessionSearchSupport.searchSessions(sessions, "needle")
        assertEquals(listOf("sess-active"), defaultHits.map { it.sessionId })

        val allHits = SessionSearchSupport.searchSessions(sessions, "needle", includeArchived = true)
        assertEquals(listOf("sess-archived", "sess-active"), allHits.map { it.sessionId })
    }

    @Test
    fun deterministicOrderingAndPaginationBoundsAreEnforced() {
        val baseTs = 1_760_000_000_000L
        val sessions = listOf(
            // Unpinned, newest updatedAt, tie-break by id ASC
            SecureConfigStore.StoredSessionRecord(
                id = "sess-b",
                title = "Tie B",
                updatedAt = baseTs + 50_000L,
                pinned = false,
                messages = listOf(SecureConfigStore.StoredSessionMessage(role = "user", content = "token", entryId = "e-b")),
            ),
            SecureConfigStore.StoredSessionRecord(
                id = "sess-a",
                title = "Tie A",
                updatedAt = baseTs + 50_000L,
                pinned = false,
                messages = listOf(SecureConfigStore.StoredSessionMessage(role = "user", content = "token", entryId = "e-a")),
            ),
            // Pinned older session must rank ahead of unpinned newer sessions
            SecureConfigStore.StoredSessionRecord(
                id = "sess-pinned-old",
                title = "Pinned Old",
                updatedAt = baseTs + 1_000L,
                pinned = true,
                messages = listOf(SecureConfigStore.StoredSessionMessage(role = "user", content = "token", entryId = "e-po")),
            ),
            SecureConfigStore.StoredSessionRecord(
                id = "sess-pinned-new",
                title = "Pinned New",
                updatedAt = baseTs + 2_000L,
                pinned = true,
                messages = listOf(SecureConfigStore.StoredSessionMessage(role = "user", content = "token", entryId = "e-pn")),
            ),
        )

        val expectedOrder = listOf("sess-pinned-new", "sess-pinned-old", "sess-a", "sess-b")
        // Negative offset clamps to 0; limit > 100 clamps to 100
        val all = SessionSearchSupport.searchSessions(sessions, "token", limit = 500, offset = -10)
        assertEquals(expectedOrder, all.map { it.sessionId })

        // limit <= 0 clamps to 1
        val minLimit = SessionSearchSupport.searchSessions(sessions, "token", limit = 0, offset = 0)
        assertEquals(listOf("sess-pinned-new"), minLimit.map { it.sessionId })

        // Middle page and empty tail page
        val page2 = SessionSearchSupport.searchSessions(sessions, "token", limit = 2, offset = 2)
        assertEquals(listOf("sess-a", "sess-b"), page2.map { it.sessionId })

        val emptyTail = SessionSearchSupport.searchSessions(sessions, "token", limit = 2, offset = 10)
        assertTrue(emptyTail.isEmpty())

        // Bounded response payload bytes for 120 matching sessions with limit=200 clamped to 100
        val many = (0 until 120).map { i ->
            SecureConfigStore.StoredSessionRecord(
                id = "s-%03d".format(i),
                title = "Session $i",
                updatedAt = baseTs + i * 100L,
                messages = listOf(
                    SecureConfigStore.StoredSessionMessage(
                        role = "assistant",
                        content = "prefix ".repeat(40) + "token" + " suffix".repeat(40),
                        entryId = "e-$i",
                    ),
                ),
            )
        }
        val cappedHits = SessionSearchSupport.searchSessions(many, "token", limit = 200, offset = 0)
        assertEquals(100, cappedHits.size)
        val payloadBytes = buildJsonObject {
            put("hits", buildJsonArray { cappedHits.forEach { add(it.toJson()) } })
        }.toString().toByteArray(StandardCharsets.UTF_8).size
        assertTrue("Expected bounded payload under 48 KiB, got $payloadBytes", payloadBytes < 48 * 1024)
    }

    @Test
    fun extractSearchSnippetRespectsBudgetAndNeverSplitsSurrogatesOrZwjClusters() {
        val family = "\uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67\u200D\uD83D\uDC66" // 👨‍👩‍👧‍👦
        val coder = "\uD83D\uDC69\u200D\uD83D\uDCBB" // 👩‍💻
        val thumbs = "\uD83D\uDC4D\uD83C\uDFFD" // 👍🏽
        val rocket = "\uD83D\uDE80" // 🚀
        val heart = "\u2764\uFE0F" // ❤️

        val samples = listOf(
            "前缀中文内容$rocket$family$coder 关键短语命中测试 $thumbs$heart$family 后缀中文说明".repeat(2),
            "$family$family$family 中间命中目标词 $coder$coder$coder",
            "$rocket".repeat(40) + "target   phrase" + "$thumbs".repeat(40),
            "完全不包含查询词的长文本$family$rocket$thumbs$heart".repeat(4),
        )

        for (raw in samples) {
            for (maxLen in listOf(12, 17, 23, 30, 45, 80, 180)) {
                val snippet = SessionSearchSupport.extractSearchSnippet(raw, "target\n  phrase", maxLen)
                assertTrue("Snippet length ${snippet.length} exceeded maxLen=$maxLen: $snippet", snippet.length <= maxLen)
                assertNoUnpairedSurrogates(snippet)
                assertNoBrokenEmojiBoundaries(snippet)
            }
        }

        // Verify normalized query whitespace matches collapsed text and centers around match
        val spacedRaw = "前文铺垫".repeat(25) + "核心\n\t检索词" + "后文说明".repeat(25)
        val centered = SessionSearchSupport.extractSearchSnippet(spacedRaw, "核心   检索词", maxLen = 40)
        assertTrue(centered.length <= 40)
        assertTrue(centered.contains("核心 检索词"))
        assertTrue(centered.startsWith("…"))
        assertTrue(centered.endsWith("…"))
        assertNoUnpairedSurrogates(centered)
    }

    @Test
    fun extractSearchSnippetRespectsBudgetForLongKeywordsAtEndAndSmallMaxLen() {
        // Reviewer regression case: long keyword at exact end with length == maxLen
        val q180 = "Q".repeat(180)
        val tailLong = SessionSearchSupport.extractSearchSnippet("prefix$q180", q180, maxLen = 180)
        assertEquals(180, tailLong.length)
        assertTrue(tailLong.startsWith("…"))
        assertTrue(tailLong.endsWith("…"))
        assertEquals("…" + "Q".repeat(178) + "…", tailLong)

        // Keyword at end that fits with only leading ellipsis (179 + 1 == 180)
        val q179 = "Q".repeat(179)
        val tailExact = SessionSearchSupport.extractSearchSnippet("prefix$q179", q179, maxLen = 180)
        assertEquals(180, tailExact.length)
        assertEquals("…$q179", tailExact)

        // Keyword at start that requires only trailing ellipsis
        val headLong = SessionSearchSupport.extractSearchSnippet("${q180}suffix", q180, maxLen = 180)
        assertEquals(180, headLong.length)
        assertEquals("Q".repeat(179) + "…", headLong)

        // Small maxLen boundaries across start, middle, end, and emoji-heavy inputs
        val family = "\uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67\u200D\uD83D\uDC66"
        val edgeCases = listOf(
            "prefixQQ" to "QQ",
            "QQsuffix" to "QQ",
            "aQ" to "Q",
            "prefixQQsuffix" to "QQ",
            "prefix" + "Q".repeat(20) to "Q".repeat(20),
            "prefix$family" to family,
            "${family}suffix" to family,
            "prefix${family}suffix" to "missing",
        )
        for ((raw, query) in edgeCases) {
            for (maxLen in 0..6) {
                val snippet = SessionSearchSupport.extractSearchSnippet(raw, query, maxLen)
                assertTrue(
                    "Snippet length ${snippet.length} exceeded maxLen=$maxLen for raw='$raw', query='$query': '$snippet'",
                    snippet.length <= maxLen,
                )
                assertFalse("Snippet must not be double ellipsis: '$snippet'", snippet == "……")
                assertNoUnpairedSurrogates(snippet)
                assertNoBrokenEmojiBoundaries(snippet)
            }
        }
    }

    private fun assertNoUnpairedSurrogates(text: String) {
        var i = 0
        while (i < text.length) {
            val ch = text[i]
            if (Character.isHighSurrogate(ch)) {
                assertTrue(
                    "Unpaired high surrogate at index $i in '$text'",
                    i + 1 < text.length && Character.isLowSurrogate(text[i + 1]),
                )
                i += 2
            } else {
                assertFalse("Unpaired low surrogate at index $i in '$text'", Character.isLowSurrogate(ch))
                i += 1
            }
        }
    }

    private fun assertNoBrokenEmojiBoundaries(text: String) {
        val body = text.removePrefix("…").removeSuffix("…")
        if (body.isEmpty()) return
        assertFalse("Snippet starts with dangling ZWJ: '$text'", body.startsWith("\u200D"))
        assertFalse("Snippet ends with dangling ZWJ: '$text'", body.endsWith("\u200D"))
        val firstCp = body.codePointAt(0)
        assertFalse("Snippet starts with orphan VS16: '$text'", firstCp == 0xFE0F || firstCp == 0xFE0E)
        assertFalse("Snippet starts with orphan skin-tone modifier: '$text'", firstCp in 0x1F3FB..0x1F3FF)
    }
}
