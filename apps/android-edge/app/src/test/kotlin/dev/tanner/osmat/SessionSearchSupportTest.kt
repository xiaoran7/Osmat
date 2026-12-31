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

    @Test
    fun extractSearchSnippetHandles256KbMessagesAndWhitespaceSpanningQueries() {
        val family = "\uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67\u200D\uD83D\uDC66"
        val block = "tool output chunk $family 0123456789 abcdefghijklmnopqrstuvwxyz\n"
        val half = block.repeat(2048) // ~140 KB

        // 1. Middle match in >256 KB body
        val midRaw = "${half}needle_mid_256k$half"
        assertTrue(midRaw.length > 256 * 1024)
        val midSnippet = SessionSearchSupport.extractSearchSnippet(midRaw, "NEEDLE_MID_256K", maxLen = 180)
        assertTrue(midSnippet.length <= 180)
        assertTrue(midSnippet.startsWith("…"))
        assertTrue(midSnippet.endsWith("…"))
        assertTrue(midSnippet.contains("needle_mid_256k"))
        assertNoUnpairedSurrogates(midSnippet)
        assertNoBrokenEmojiBoundaries(midSnippet)

        // 2. Start match and end match in >256 KB body
        val startSnippet = SessionSearchSupport.extractSearchSnippet("needle_start_256k $half$half", "needle_start_256k", maxLen = 180)
        assertTrue(startSnippet.length <= 180)
        assertFalse(startSnippet.startsWith("…"))
        assertTrue(startSnippet.endsWith("…"))
        assertTrue(startSnippet.startsWith("needle_start_256k"))
        assertNoUnpairedSurrogates(startSnippet)
        assertNoBrokenEmojiBoundaries(startSnippet)

        val endSnippet = SessionSearchSupport.extractSearchSnippet("$half${half}needle_end_256k", "needle_end_256k", maxLen = 180)
        assertTrue(endSnippet.length <= 180)
        assertTrue(endSnippet.startsWith("…"))
        assertFalse(endSnippet.endsWith("…"))
        assertTrue(endSnippet.endsWith("needle_end_256k"))
        assertNoUnpairedSurrogates(endSnippet)
        assertNoBrokenEmojiBoundaries(endSnippet)

        // 3. Unmatched query in >256 KB body returns prefix with trailing ellipsis only
        val missSnippet = SessionSearchSupport.extractSearchSnippet("$half$half", "definitely_absent_token", maxLen = 180)
        assertTrue(missSnippet.length <= 180)
        assertFalse(missSnippet.startsWith("…"))
        assertTrue(missSnippet.endsWith("…"))
        assertNoUnpairedSurrogates(missSnippet)
        assertNoBrokenEmojiBoundaries(missSnippet)

        // 4. Multi-word query spanning mixed whitespace prefers first normalized match
        val spaced256k = "${half}FIRST_HIT\n\t  marker   token$half SECOND_HIT marker token $half"
        val spacedSnippet = SessionSearchSupport.extractSearchSnippet(spaced256k, "marker\n  token", maxLen = 180)
        assertTrue(spacedSnippet.length <= 180)
        assertTrue(spacedSnippet.startsWith("…"))
        assertTrue(spacedSnippet.endsWith("…"))
        assertTrue("Should match first normalized occurrence: $spacedSnippet", spacedSnippet.contains("FIRST_HIT marker token"))

        // 5. Fallback to longest individual term when full multi-word phrase is absent
        val fallbackRaw = "${half}longest_term_match$half"
        val fallbackSnippet = SessionSearchSupport.extractSearchSnippet(fallbackRaw, "tiny longest_term_match absent", maxLen = 180)
        assertTrue(fallbackSnippet.length <= 180)
        assertTrue(fallbackSnippet.contains("longest_term_match"))

        // 6. Short body padded with abundant whitespace does not emit spurious ellipses
        val paddedShort = " \n\t ".repeat(500) + "compact   value" + " \r\n ".repeat(500)
        assertEquals("compact value", SessionSearchSupport.extractSearchSnippet(paddedShort, "compact value", maxLen = 180))
    }

    @Test
    fun resolveSearchEntryIdMatchesProjectEntriesAcrossAllMessageKindsAndDuplicates() {
        val baseTs = 1_760_000_000_000L
        val messages = listOf(
            SecureConfigStore.StoredSessionMessage(
                role = "user",
                content = "first user prompt",
                timestampMs = baseTs,
                entryId = "dup-id",
            ),
            SecureConfigStore.StoredSessionMessage(
                role = "assistant",
                content = "assistant reply with duplicate id and tool call",
                timestampMs = baseTs + 1_000L,
                entryId = "dup-id",
                toolCalls = listOf(
                    SecureConfigStore.StoredToolCall(id = "call-1", name = "shell", argumentsJson = "{}"),
                    SecureConfigStore.StoredToolCall(id = "dup-id", name = "read", argumentsJson = "{}"),
                ),
            ),
            SecureConfigStore.StoredSessionMessage(
                role = "tool_result",
                content = "paired tool output",
                timestampMs = baseTs + 2_000L,
                entryId = "tr-1",
                toolCallId = "call-1",
                toolName = "shell",
            ),
            SecureConfigStore.StoredSessionMessage(
                role = "assistant",
                content = "",
                timestampMs = baseTs + 3_000L,
                entryId = "tool-only-assistant",
                toolCalls = listOf(
                    SecureConfigStore.StoredToolCall(id = "call-2", name = "fetch", argumentsJson = "{}"),
                    SecureConfigStore.StoredToolCall(id = "call-3", name = "write", argumentsJson = "{}"),
                ),
            ),
            SecureConfigStore.StoredSessionMessage(
                role = "tool",
                content = "paired tool role output with colliding call id",
                timestampMs = baseTs + 4_000L,
                entryId = "dup-id",
                toolCallId = "call-2",
                toolName = "fetch",
            ),
            SecureConfigStore.StoredSessionMessage(
                role = "tool_result",
                content = "unpaired tool output",
                timestampMs = baseTs + 5_000L,
                entryId = "",
                toolCallId = "unknown-call",
                toolName = "misc",
            ),
            SecureConfigStore.StoredSessionMessage(
                role = "assistant",
                content = "",
                thinkingBlocks = listOf(SecureConfigStore.StoredThinkingBlock(thinking = "hidden reasoning block")),
                timestampMs = baseTs + 6_000L,
                entryId = "think-only",
                toolCalls = listOf(SecureConfigStore.StoredToolCall(id = "call-4", name = "grep", argumentsJson = "{}")),
            ),
            SecureConfigStore.StoredSessionMessage(
                role = "compaction",
                content = "checkpoint summary",
                timestampMs = baseTs + 7_000L,
                entryId = "dup-id",
            ),
            SecureConfigStore.StoredSessionMessage(
                role = "system",
                content = "custom non-projected role",
                timestampMs = baseTs + 8_000L,
                entryId = "",
            ),
            SecureConfigStore.StoredSessionMessage(
                role = "user",
                content = "trailing user message after target",
                timestampMs = baseTs + 9_000L,
                entryId = "tail-user",
            ),
        )
        val record = SecureConfigStore.StoredSessionRecord(
            id = "sess-parity",
            title = "EntryId Parity Session",
            updatedAt = baseTs + 9_000L,
            messages = messages,
        )

        val refs = SessionStoreSupport.projectEntries(record)
        for (idx in messages.indices) {
            var fallbackRef: SessionStoreSupport.ProjectedEntryRef? = null
            var nonToolRef: SessionStoreSupport.ProjectedEntryRef? = null
            for (ref in refs) {
                if (ref.messageIndex != idx) continue
                if (fallbackRef == null) fallbackRef = ref
                if (ref.kind != "tool_call") {
                    nonToolRef = ref
                    break
                }
            }
            val expected = (nonToolRef ?: fallbackRef)?.entryId
                ?: messages[idx].entryId.ifBlank { "${record.id}_msg_$idx" }
            val actual = SessionStoreSupport.resolveSearchEntryId(record, idx)
            assertEquals("Mismatch at message index $idx (role=${messages[idx].role})", expected, actual)
        }
        assertEquals(null, SessionStoreSupport.resolveSearchEntryId(record, -1))
        assertEquals(null, SessionStoreSupport.resolveSearchEntryId(record, messages.size))
    }

    @Test
    fun extractSearchSnippetHandlesExtremeMaxLenWithoutOverflow() {
        val raw = "  alpha   beta\n\tgamma  "
        assertEquals(
            "alpha beta gamma",
            SessionSearchSupport.extractSearchSnippet(raw, "beta", maxLen = Int.MAX_VALUE),
        )
        assertEquals(
            "alpha beta gamma",
            SessionSearchSupport.extractSearchSnippet(raw, "missing", maxLen = Int.MAX_VALUE),
        )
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

    @Test
    fun collapsesUnicodeSpacePaddingAroundMatch() {
        for (space in listOf("\u00A0", "\u3000", "\u2003")) {
            val raw = "前文" + space.repeat(400) + "needle" + space.repeat(400) + "后文"
            assertEquals("前文 needle 后文", SessionSearchSupport.extractSearchSnippet(raw, "needle"))
        }
    }

    @Test
    fun searchSessionsMatchesAcrossNewlinesTabsRepeatedAndFullwidthSpaces() {
        val baseTs = 1_760_000_000_000L
        val sessions = listOf(
            SecureConfigStore.StoredSessionRecord(
                id = "sess-content",
                title = "正文跨空白命中",
                updatedAt = baseTs + 30_000L,
                messages = listOf(
                    SecureConfigStore.StoredSessionMessage(
                        role = "assistant",
                        content = "排查记录：\n同步\r\n\t  策略\u3000已更新",
                        timestampMs = baseTs + 30_000L,
                        entryId = "entry-content",
                    ),
                ),
            ),
            SecureConfigStore.StoredSessionRecord(
                id = "sess-thinking",
                title = "思考块跨空白命中",
                updatedAt = baseTs + 20_000L,
                messages = listOf(
                    SecureConfigStore.StoredSessionMessage(
                        role = "assistant",
                        content = "最终答复不含检索短语",
                        thinkingBlocks = listOf(
                            SecureConfigStore.StoredThinkingBlock(
                                thinking = "先检查\t\t缓存\n  失效\u3000路径",
                            ),
                        ),
                        timestampMs = baseTs + 20_000L,
                        entryId = "entry-thinking",
                    ),
                ),
            ),
            SecureConfigStore.StoredSessionRecord(
                id = "sess-title",
                title = "部署\u3000回滚\n\t指南",
                updatedAt = baseTs + 10_000L,
                messages = listOf(
                    SecureConfigStore.StoredSessionMessage(
                        role = "user",
                        content = "正文无匹配词",
                        timestampMs = baseTs + 10_000L,
                        entryId = "entry-title",
                    ),
                ),
            ),
        )

        // Content match across CRLF, tab, repeated spaces, and fullwidth space (\u3000)
        val contentHits = SessionSearchSupport.searchSessions(sessions, "  同步\u3000\u3000策略   已更新\t")
        assertEquals(listOf("sess-content"), contentHits.map { it.sessionId })
        assertEquals("entry-content", contentHits.first().entryId)
        assertTrue(contentHits.first().snippet.contains("同步 策略 已更新"))

        // Thinking match across tabs, newline, repeated spaces, and fullwidth space
        val thinkingHits = SessionSearchSupport.searchSessions(sessions, "缓存 失效 路径")
        assertEquals(listOf("sess-thinking"), thinkingHits.map { it.sessionId })
        assertEquals("entry-thinking", thinkingHits.first().entryId)
        assertTrue(thinkingHits.first().snippet.contains("缓存 失效 路径"))

        // Title match across fullwidth space, newline, and tab
        val titleHits = SessionSearchSupport.searchSessions(sessions, "\u3000部署   回滚\n指南\u3000")
        assertEquals(listOf("sess-title"), titleHits.map { it.sessionId })
        assertEquals(null, titleHits.first().entryId)
        assertEquals("部署 回滚 指南", titleHits.first().snippet)

        // Snippet extraction also normalizes fullwidth space in query on desktop JVM
        val snippetRaw = "前文铺垫".repeat(25) + "中文\n\t搜索词" + "后文说明".repeat(25)
        val snippet = SessionSearchSupport.extractSearchSnippet(snippetRaw, "\u3000中文\u3000搜索词\u3000", maxLen = 40)
        assertTrue(snippet.length <= 40)
        assertTrue(snippet.contains("中文 搜索词"))

        // Whitespace-only queries (including fullwidth and NBSP) return emptyList
        for (blank in listOf("", "   ", "\n\t\r", "\u3000", "\u3000 \n\t\u00A0")) {
            assertTrue(
                "Expected empty hits for whitespace-only query '${blank.replace("\n", "\\n")}'",
                SessionSearchSupport.searchSessions(sessions, blank).isEmpty(),
            )
        }
    }

    @Test
    fun parseSearchRequestValidatesAllFilterParametersAndRejectsInvalidValues() {
        val valid = SessionSearchSupport.parseSearchRequest(
            mapOf(
                "q" to "  deploy  ",
                "limit" to "50",
                "offset" to "5",
                "role" to "TOOL",
                "updatedAfter" to "2026-01-15T08:00:00+08:00",
                "workspacePath" to "/workspace/mobile",
                "groupId" to "grp-ops",
                "modelId" to "claude-sonnet",
                "includeArchived" to "1",
                "hitsPerSession" to "5",
            ),
        ) as SessionSearchSupport.ParsedSessionSearchRequest.Valid
        assertEquals("deploy", valid.query)
        assertEquals(50, valid.limit)
        assertEquals(5, valid.offset)
        assertEquals("tool", valid.options.role)
        assertEquals(java.time.Instant.parse("2026-01-15T00:00:00Z").toEpochMilli(), valid.options.updatedAfterMs)
        assertEquals("/workspace/mobile", valid.options.workspacePath)
        assertEquals("grp-ops", valid.options.groupId)
        assertEquals("claude-sonnet", valid.options.modelId)
        assertTrue(valid.options.includeArchived)
        assertEquals(5, valid.options.hitsPerSession)

        val roleAll = SessionSearchSupport.parseSearchRequest(
            mapOf("q" to "x", "role" to "all", "updatedAfter" to "1760000000000", "includeArchived" to "0"),
        ) as SessionSearchSupport.ParsedSessionSearchRequest.Valid
        assertEquals(null, roleAll.options.role)
        assertEquals(1_760_000_000_000L, roleAll.options.updatedAfterMs)
        assertFalse(roleAll.options.includeArchived)

        val dateOnly = SessionSearchSupport.parseSearchRequest(
            mapOf("q" to "x", "updatedAfter" to "2026-02-01"),
        ) as SessionSearchSupport.ParsedSessionSearchRequest.Valid
        assertEquals(java.time.Instant.parse("2026-02-01T00:00:00Z").toEpochMilli(), dateOnly.options.updatedAfterMs)

        val invalidCases = listOf(
            mapOf("q" to "x", "role" to "system"),
            mapOf("q" to "x", "updatedAfter" to "not-a-date"),
            mapOf("q" to "x", "updatedAfter" to "-10"),
            mapOf("q" to "x", "includeArchived" to "yes"),
            mapOf("q" to "x", "hitsPerSession" to "0"),
            mapOf("q" to "x", "hitsPerSession" to "21"),
            mapOf("q" to "x", "hitsPerSession" to "2.5"),
            mapOf("q" to "x", "hitsPerSession" to "abc"),
        )
        for (params in invalidCases) {
            val parsed = SessionSearchSupport.parseSearchRequest(params)
            assertTrue("Expected Invalid for $params, got $parsed", parsed is SessionSearchSupport.ParsedSessionSearchRequest.Invalid)
            val invalid = parsed as SessionSearchSupport.ParsedSessionSearchRequest.Invalid
            assertEquals("invalid_search_param", invalid.error)
            assertTrue(invalid.message.isNotBlank())
        }
    }

    @Test
    fun searchSessionsAppliesFiltersMultiHitAggregationAndRoleTitleSuppression() {
        val baseTs = 1_760_000_000_000L
        val sessions = listOf(
            SecureConfigStore.StoredSessionRecord(
                id = "sess-multi",
                title = "多命中会话",
                modelId = "model-a",
                groupId = "grp-1",
                updatedAt = baseTs + 30_000L,
                messages = listOf(
                    SecureConfigStore.StoredSessionMessage(role = "user", content = "needle user 1", entryId = "m-u1"),
                    SecureConfigStore.StoredSessionMessage(role = "assistant", content = "needle assistant 1", entryId = "m-a1"),
                    SecureConfigStore.StoredSessionMessage(role = "tool", content = "needle tool 1", entryId = "m-t1"),
                    SecureConfigStore.StoredSessionMessage(role = "tool_result", content = "needle tool_result 2", entryId = "m-t2"),
                    SecureConfigStore.StoredSessionMessage(role = "tool_call", content = "needle tool_call 3", entryId = "m-t3"),
                ),
            ),
            SecureConfigStore.StoredSessionRecord(
                id = "sess-title-only",
                title = "仅标题包含 needle",
                modelId = "model-a",
                groupId = "grp-1",
                updatedAt = baseTs + 20_000L,
                messages = listOf(
                    SecureConfigStore.StoredSessionMessage(role = "user", content = "正文不含目标词", entryId = "t-u1"),
                ),
            ),
            SecureConfigStore.StoredSessionRecord(
                id = "sess-other-meta",
                title = "其他分组与模型",
                modelId = "model-b",
                groupId = "grp-2",
                updatedAt = baseTs + 10_000L,
                messages = listOf(
                    SecureConfigStore.StoredSessionMessage(role = "user", content = "needle in other meta", entryId = "o-u1"),
                ),
            ),
            SecureConfigStore.StoredSessionRecord(
                id = "sess-archived",
                title = "归档会话",
                modelId = "model-a",
                groupId = "grp-1",
                updatedAt = baseTs + 40_000L,
                archived = true,
                messages = listOf(
                    SecureConfigStore.StoredSessionMessage(role = "assistant", content = "needle archived", entryId = "a-1"),
                ),
            ),
        )

        // Multi-hit aggregation with hitsPerSession = 2 collects newest 2 matches and counts all 5
        val multiHits = SessionSearchSupport.searchSessions(
            sessions,
            "needle",
            options = SessionSearchSupport.SessionSearchOptions(groupId = "grp-1", modelId = "model-a", hitsPerSession = 2),
        )
        assertEquals(listOf("sess-multi", "sess-title-only"), multiHits.map { it.sessionId })
        val first = multiHits[0]
        assertEquals("m-t3", first.entryId)
        assertEquals("tool_call", first.role)
        assertEquals(5, first.matchCount)
        assertEquals(listOf("m-t3", "m-t2"), first.matches?.map { it.entryId })
        val firstJson = first.toJson()
        assertEquals("tool_call", firstJson["role"].toString().trim('"'))
        assertEquals("5", firstJson["matchCount"].toString())
        assertTrue(firstJson.containsKey("matches"))

        // Title-only fallback works without role filter and is suppressed when role is set
        val titleHit = multiHits[1]
        assertEquals(null, titleHit.entryId)
        assertEquals(null, titleHit.role)
        assertEquals(1, titleHit.matchCount)
        assertEquals(1, titleHit.matches?.size)

        // role=tool matches tool, tool_result, and tool_call and suppresses title-only session
        val toolHits = SessionSearchSupport.searchSessions(
            sessions,
            "needle",
            options = SessionSearchSupport.SessionSearchOptions(role = "tool", hitsPerSession = 5),
        )
        assertEquals(listOf("sess-multi"), toolHits.map { it.sessionId })
        assertEquals(3, toolHits.single().matchCount)
        assertEquals(listOf("m-t3", "m-t2", "m-t1"), toolHits.single().matches?.map { it.entryId })

        // updatedAfterMs filters inclusively (>=) and respects includeArchived
        val recentWithArchived = SessionSearchSupport.searchSessions(
            sessions,
            "needle",
            options = SessionSearchSupport.SessionSearchOptions(updatedAfterMs = baseTs + 30_000L, includeArchived = true),
        )
        assertEquals(listOf("sess-archived", "sess-multi"), recentWithArchived.map { it.sessionId })
        assertEquals(null, recentWithArchived[1].matches)
        assertEquals(5, recentWithArchived[1].matchCount)
    }
}
