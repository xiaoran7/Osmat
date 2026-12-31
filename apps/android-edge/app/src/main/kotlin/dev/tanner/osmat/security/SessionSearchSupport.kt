package dev.tanner.osmat.security

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.text.BreakIterator
import java.time.Instant
import java.time.LocalDate
import java.time.OffsetDateTime
import java.time.ZoneOffset
import java.util.Locale

/**
 * Deduplicated, archive-aware cross-session search and grapheme-safe snippet extraction
 * for Android standalone session storage.
 *
 * Author: Tanner
 */
internal object SessionSearchSupport {

    private const val GRAPHEME_MARGIN = 32
    private const val ZWJ = 0x200D
    private const val VARIATION_SELECTOR_TEXT = 0xFE0E
    private const val VARIATION_SELECTOR_EMOJI = 0xFE0F
    private const val SKIN_TONE_START = 0x1F3FB
    private const val SKIN_TONE_END = 0x1F3FF
    const val MAX_HITS_PER_SESSION = 20
    private val VALID_ROLES = setOf("all", "user", "assistant", "tool")
    private val STRICT_INT_REGEX = Regex("^-?\\d+$")

    data class SessionSearchOptions(
        val role: String? = null,
        val updatedAfterMs: Long? = null,
        val workspacePath: String? = null,
        val groupId: String? = null,
        val modelId: String? = null,
        val includeArchived: Boolean = false,
        val hitsPerSession: Int = 1,
    )

    data class SessionSearchMatch(
        val entryId: String? = null,
        val role: String? = null,
        val snippet: String,
    ) {
        fun toJson(): JsonObject = buildJsonObject {
            if (!entryId.isNullOrBlank()) put("entryId", entryId)
            if (!role.isNullOrBlank()) put("role", role)
            put("snippet", snippet)
        }
    }

    sealed class ParsedSessionSearchRequest {
        data class Valid(
            val query: String,
            val limit: Int,
            val offset: Int,
            val options: SessionSearchOptions,
        ) : ParsedSessionSearchRequest()

        data class Invalid(
            val error: String = "invalid_search_param",
            val message: String,
        ) : ParsedSessionSearchRequest() {
            fun toJson(): JsonObject = buildJsonObject {
                put("ok", false)
                put("error", error)
                put("message", message)
            }
        }
    }

    data class SessionSearchHit(
        val sessionId: String,
        val title: String,
        val updatedAt: String,
        val snippet: String,
        val entryId: String? = null,
        val role: String? = null,
        val matchCount: Int? = null,
        val matches: List<SessionSearchMatch>? = null,
    ) {
        fun toJson(): JsonObject = buildJsonObject {
            put("sessionId", sessionId)
            put("title", title)
            put("updatedAt", updatedAt)
            put("snippet", snippet)
            if (!entryId.isNullOrBlank()) put("entryId", entryId)
            if (!role.isNullOrBlank()) put("role", role)
            if (matchCount != null && matchCount >= 1) put("matchCount", matchCount)
            if (!matches.isNullOrEmpty()) {
                put("matches", buildJsonArray { matches.forEach { add(it.toJson()) } })
            }
        }
    }

    private data class MessageHitCandidate(
        val index: Int,
        val body: String,
        val range: IntRange,
    )

    private fun parseUpdatedAfterMs(raw: String): Long? {
        if (raw.all { it in '0'..'9' }) {
            val ms = raw.toLongOrNull() ?: return null
            if (ms < 0L) return null
            return try {
                Instant.ofEpochMilli(ms).toEpochMilli()
            } catch (_: Exception) {
                null
            }
        }
        return try {
            Instant.parse(raw).toEpochMilli()
        } catch (_: Exception) {
            try {
                OffsetDateTime.parse(raw).toInstant().toEpochMilli()
            } catch (_: Exception) {
                try {
                    LocalDate.parse(raw).atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli()
                } catch (_: Exception) {
                    null
                }
            }
        }
    }

    private fun parseOptionalBool(raw: String): Boolean? = when (raw.lowercase(Locale.ROOT)) {
        "true", "1" -> true
        "false", "0" -> false
        else -> null
    }

    fun parseSearchRequest(queryParams: Map<String, String>): ParsedSessionSearchRequest {
        val query = queryParams["q"]?.trim().orEmpty()
        val limit = queryParams["limit"]?.trim()?.toIntOrNull()?.coerceIn(1, 100) ?: 20
        val offset = queryParams["offset"]?.trim()?.toIntOrNull()?.coerceAtLeast(0) ?: 0

        var role: String? = null
        val roleParam = queryParams["role"]?.trim()?.lowercase(Locale.ROOT).orEmpty()
        if (roleParam.isNotEmpty()) {
            if (roleParam !in VALID_ROLES) {
                return ParsedSessionSearchRequest.Invalid(
                    message = """Invalid "role" parameter; expected one of: all, user, assistant, tool.""",
                )
            }
            if (roleParam != "all") role = roleParam
        }

        var updatedAfterMs: Long? = null
        val updatedAfterParam = queryParams["updatedAfter"]?.trim().orEmpty()
        if (updatedAfterParam.isNotEmpty()) {
            updatedAfterMs = parseUpdatedAfterMs(updatedAfterParam) ?: return ParsedSessionSearchRequest.Invalid(
                message = """Invalid "updatedAfter" parameter; expected an ISO-8601 timestamp or epoch milliseconds.""",
            )
        }

        val workspacePath = queryParams["workspacePath"]?.trim()?.takeIf { it.isNotEmpty() }
        val groupId = queryParams["groupId"]?.trim()?.takeIf { it.isNotEmpty() }
        val modelId = queryParams["modelId"]?.trim()?.takeIf { it.isNotEmpty() }

        var includeArchived = false
        val includeArchivedParam = queryParams["includeArchived"]?.trim().orEmpty()
        if (includeArchivedParam.isNotEmpty()) {
            includeArchived = parseOptionalBool(includeArchivedParam) ?: return ParsedSessionSearchRequest.Invalid(
                message = """Invalid "includeArchived" parameter; expected true, false, 1, or 0.""",
            )
        }

        var hitsPerSession = 1
        val hitsPerSessionParam = queryParams["hitsPerSession"]?.trim().orEmpty()
        if (hitsPerSessionParam.isNotEmpty()) {
            val parsedHits = if (STRICT_INT_REGEX.matches(hitsPerSessionParam)) hitsPerSessionParam.toIntOrNull() else null
            if (parsedHits == null || parsedHits < 1 || parsedHits > MAX_HITS_PER_SESSION) {
                return ParsedSessionSearchRequest.Invalid(
                    message = """Invalid "hitsPerSession" parameter; expected an integer between 1 and $MAX_HITS_PER_SESSION.""",
                )
            }
            hitsPerSession = parsedHits
        }

        return ParsedSessionSearchRequest.Valid(
            query = query,
            limit = limit,
            offset = offset,
            options = SessionSearchOptions(
                role = role,
                updatedAfterMs = updatedAfterMs,
                workspacePath = workspacePath,
                groupId = groupId,
                modelId = modelId,
                includeArchived = includeArchived,
                hitsPerSession = hitsPerSession,
            ),
        )
    }

    private fun matchesMessageRole(messageRole: String, filterRole: String?): Boolean {
        if (filterRole == null) return true
        val normalized = messageRole.trim().lowercase(Locale.ROOT)
        return when (filterRole) {
            "user" -> normalized == "user"
            "assistant" -> normalized == "assistant"
            "tool" -> SessionStoreSupport.isToolRole(normalized) || normalized == "tool_call"
            else -> false
        }
    }

    private data class BoundedSnippetWindow(
        val text: String,
        val matchIdx: Int,
        val matchLen: Int,
        val hasPrefixOutside: Boolean,
        val hasSuffixOutside: Boolean,
    )

    // Android's `\s` also matches Unicode spaces (NBSP, U+3000), unlike the desktop JVM.
    private fun isCollapsibleWhitespace(ch: Char): Boolean = ch.isWhitespace()

    private fun normalizeQueryWhitespace(raw: String): String {
        val sb = StringBuilder(raw.length)
        var inWs = false
        for (ch in raw) {
            if (isCollapsibleWhitespace(ch)) {
                if (sb.isNotEmpty() && !inWs) {
                    sb.append(' ')
                    inWs = true
                }
            } else {
                sb.append(ch)
                inWs = false
            }
        }
        if (sb.isNotEmpty() && sb[sb.length - 1] == ' ') {
            sb.setLength(sb.length - 1)
        }
        return sb.toString()
    }

    private fun indexOfIgnoreCase(haystack: String, needle: String, startIndex: Int = 0): Int {
        val needleLen = needle.length
        if (needleLen == 0) return startIndex.coerceIn(0, haystack.length)
        val maxStart = haystack.length - needleLen
        if (startIndex > maxStart) return -1
        val first = needle[0]
        if (first >= '\u0080') {
            return haystack.indexOf(needle, startIndex = startIndex.coerceAtLeast(0), ignoreCase = true)
        }
        val firstLower = if (first in 'A'..'Z') (first.code + 32).toChar() else first
        val firstUpper = if (first in 'a'..'z') (first.code - 32).toChar() else first
        var i = startIndex.coerceAtLeast(0)
        while (i <= maxStart) {
            val c = haystack[i]
            val firstMatch = if (c < '\u0080') {
                c == firstLower || c == firstUpper
            } else {
                c.equals(first, ignoreCase = true)
            }
            if (firstMatch && (needleLen == 1 || haystack.regionMatches(i + 1, needle, 1, needleLen - 1, ignoreCase = true))) {
                return i
            }
            i += 1
        }
        return -1
    }

    private fun hasNonWhitespaceBefore(raw: String, endExclusive: Int): Boolean {
        for (i in (endExclusive - 1) downTo 0) {
            if (!raw[i].isWhitespace()) return true
        }
        return false
    }

    private fun hasNonWhitespaceFrom(raw: String, startInclusive: Int): Boolean {
        for (i in startInclusive until raw.length) {
            if (!raw[i].isWhitespace()) return true
        }
        return false
    }

    private fun findNormalizedRange(raw: String, cleanNeedle: String): IntRange? {
        if (cleanNeedle.isEmpty()) return null
        if (!cleanNeedle.contains(' ')) {
            val idx = indexOfIgnoreCase(raw, cleanNeedle)
            return if (idx >= 0) idx until (idx + cleanNeedle.length) else null
        }
        val tokens = cleanNeedle.split(' ')
        val first = tokens[0]
        var searchFrom = 0
        while (searchFrom <= raw.length - first.length) {
            val start = indexOfIgnoreCase(raw, first, searchFrom)
            if (start < 0) return null
            var cursor = start + first.length
            var matched = true
            for (t in 1 until tokens.size) {
                if (cursor >= raw.length || !isCollapsibleWhitespace(raw[cursor])) {
                    matched = false
                    break
                }
                while (cursor < raw.length && isCollapsibleWhitespace(raw[cursor])) {
                    cursor += 1
                }
                val token = tokens[t]
                if (!raw.regionMatches(cursor, token, 0, token.length, ignoreCase = true)) {
                    matched = false
                    break
                }
                cursor += token.length
            }
            if (matched) return start until cursor
            searchFrom = start + 1
        }
        return null
    }

    private fun slicePrefixWindow(raw: String, maxLen: Int): BoundedSnippetWindow {
        var i = 0
        while (i < raw.length && raw[i].isWhitespace()) i += 1
        if (i >= raw.length) {
            return BoundedSnippetWindow("", -1, 0, hasPrefixOutside = false, hasSuffixOutside = false)
        }
        val limit = maxLen.coerceAtMost(Int.MAX_VALUE - GRAPHEME_MARGIN) + GRAPHEME_MARGIN
        val sb = StringBuilder(limit.coerceAtMost(raw.length - i) + 4)
        var inWs = false
        while (i < raw.length && sb.length < limit) {
            val ch = raw[i]
            if (isCollapsibleWhitespace(ch)) {
                if (!inWs) {
                    sb.append(' ')
                    inWs = true
                }
                i += 1
            } else {
                sb.append(ch)
                inWs = false
                i += 1
                if (sb.length == limit && Character.isHighSurrogate(ch) && i < raw.length && Character.isLowSurrogate(raw[i])) {
                    sb.append(raw[i])
                    i += 1
                }
            }
        }
        val hasSuffixOutside = hasNonWhitespaceFrom(raw, i)
        if (!hasSuffixOutside) {
            while (sb.isNotEmpty() && sb[sb.length - 1].isWhitespace()) {
                sb.setLength(sb.length - 1)
            }
        }
        return BoundedSnippetWindow(sb.toString(), -1, 0, hasPrefixOutside = false, hasSuffixOutside = hasSuffixOutside)
    }

    private fun sliceMatchWindow(raw: String, rawMatchStart: Int, rawMatchEnd: Int, maxLen: Int): BoundedSnippetWindow {
        val sideBudget = maxLen.coerceAtMost(Int.MAX_VALUE - GRAPHEME_MARGIN) + GRAPHEME_MARGIN
        var leftRawStart = rawMatchStart
        var leftCollapsed = 0
        var inWsBack = false
        var idx = rawMatchStart - 1
        while (idx >= 0 && leftCollapsed < sideBudget) {
            val ch = raw[idx]
            if (isCollapsibleWhitespace(ch)) {
                if (!inWsBack) {
                    leftCollapsed += 1
                    inWsBack = true
                }
            } else {
                leftCollapsed += 1
                inWsBack = false
            }
            leftRawStart = idx
            idx -= 1
        }
        if (leftRawStart > 0 && Character.isLowSurrogate(raw[leftRawStart]) && Character.isHighSurrogate(raw[leftRawStart - 1])) {
            leftRawStart -= 1
        }
        val hasPrefixOutside = hasNonWhitespaceBefore(raw, leftRawStart)

        val initialCapacity = (sideBudget.toLong() * 2L + 16L)
            .coerceAtMost((raw.length - leftRawStart).toLong() + 16L)
            .toInt()
        val sb = StringBuilder(initialCapacity)
        var i = leftRawStart
        if (!hasPrefixOutside) {
            while (i < rawMatchStart && raw[i].isWhitespace()) i += 1
        }
        var inWs = false
        while (i < rawMatchStart) {
            val ch = raw[i]
            if (isCollapsibleWhitespace(ch)) {
                if (!inWs) {
                    sb.append(' ')
                    inWs = true
                }
            } else {
                sb.append(ch)
                inWs = false
            }
            i += 1
        }
        val matchIdx = sb.length
        val forwardLimit = sideBudget.coerceAtMost(Int.MAX_VALUE - matchIdx) + matchIdx
        var matchEndInWindow = -1
        inWs = false
        while (i < raw.length && sb.length < forwardLimit) {
            if (i == rawMatchEnd) {
                matchEndInWindow = sb.length
            }
            val ch = raw[i]
            if (isCollapsibleWhitespace(ch)) {
                if (!inWs) {
                    sb.append(' ')
                    inWs = true
                }
                i += 1
            } else {
                sb.append(ch)
                inWs = false
                i += 1
                if (sb.length == forwardLimit && Character.isHighSurrogate(ch) && i < raw.length && Character.isLowSurrogate(raw[i])) {
                    sb.append(raw[i])
                    i += 1
                }
            }
        }
        if (matchEndInWindow < 0) {
            matchEndInWindow = sb.length
        }
        val hasSuffixOutside = hasNonWhitespaceFrom(raw, i)
        if (!hasSuffixOutside) {
            while (sb.isNotEmpty() && sb[sb.length - 1].isWhitespace()) {
                sb.setLength(sb.length - 1)
            }
            if (matchEndInWindow > sb.length) matchEndInWindow = sb.length
        }
        return BoundedSnippetWindow(
            text = sb.toString(),
            matchIdx = matchIdx,
            matchLen = (matchEndInWindow - matchIdx).coerceAtLeast(0),
            hasPrefixOutside = hasPrefixOutside,
            hasSuffixOutside = hasSuffixOutside,
        )
    }

    fun extractSearchSnippet(raw: String, query: String, maxLen: Int = 180): String =
        extractSearchSnippetInternal(raw, query, maxLen, precomputedMatchRange = null)

    private fun extractSearchSnippetInternal(
        raw: String,
        query: String,
        maxLen: Int,
        precomputedMatchRange: IntRange?,
    ): String {
        if (raw.isEmpty() || maxLen <= 0) return ""

        var matchRange = precomputedMatchRange
        if (matchRange == null) {
            val cleanQuery = normalizeQueryWhitespace(query)
            matchRange = if (cleanQuery.isNotEmpty()) findNormalizedRange(raw, cleanQuery) else null
            if (matchRange == null && cleanQuery.isNotEmpty()) {
                val terms = cleanQuery.split(' ').filter { it.isNotEmpty() }.sortedByDescending { it.length }
                for (term in terms) {
                    val range = findNormalizedRange(raw, term)
                    if (range != null) {
                        matchRange = range
                        break
                    }
                }
            }
        }

        val bounded = if (matchRange != null) {
            sliceMatchWindow(raw, matchRange.first, matchRange.last + 1, maxLen)
        } else {
            slicePrefixWindow(raw, maxLen)
        }
        val cleaned = bounded.text
        if (cleaned.isEmpty()) return ""
        if (!bounded.hasPrefixOutside && !bounded.hasSuffixOutside && cleaned.length <= maxLen) {
            return cleaned
        }

        if (bounded.matchIdx < 0) {
            if (maxLen == 1) return "…"
            val safeEnd = adjustEndBoundary(cleaned, 0, (maxLen - 1).coerceAtMost(cleaned.length))
            return cleaned.substring(0, safeEnd).trimEnd() + "…"
        }

        val matchIdx = bounded.matchIdx
        val matchLen = bounded.matchLen
        val windowBefore = (maxLen - matchLen).coerceAtLeast(0) / 3
        var start = (matchIdx - windowBefore).coerceAtLeast(0)
        var end = (start + maxLen).coerceAtMost(cleaned.length)
        if (end - start < maxLen) {
            start = (end - maxLen).coerceAtLeast(0)
        }

        while (true) {
            val hasPrefix = bounded.hasPrefixOutside || start > 0
            val hasSuffix = bounded.hasSuffixOutside || end < cleaned.length
            val ellipsisCount = (if (hasPrefix) 1 else 0) + (if (hasSuffix) 1 else 0)
            val contentBudget = (maxLen - ellipsisCount).coerceAtLeast(0)
            if (contentBudget == 0) {
                return if (hasPrefix || hasSuffix) "…" else ""
            }
            if (end - start <= contentBudget) break

            val trim = (end - start) - contentBudget
            val trimLeft = if (hasPrefix) (trim + 1) / 2 else 0
            val trimRight = trim - trimLeft
            start = (start + trimLeft).coerceAtMost(matchIdx)
            val minEnd = (matchIdx + matchLen.coerceAtMost(contentBudget)).coerceAtMost(cleaned.length)
            end = (end - trimRight).coerceAtLeast(minEnd)
            if (end - start > contentBudget) {
                end = (start + contentBudget).coerceAtMost(cleaned.length)
            }
        }

        val needStartAdjust = start > 0
        val needEndAdjust = end < cleaned.length
        val bi = if (needStartAdjust || needEndAdjust) {
            BreakIterator.getCharacterInstance(Locale.ROOT).apply { setText(cleaned) }
        } else {
            null
        }
        val safeStart = if (needStartAdjust) adjustStartBoundary(cleaned, start, end, bi) else 0
        val safeEnd = if (needEndAdjust) adjustEndBoundary(cleaned, safeStart, end, bi) else cleaned.length
        if (safeStart >= safeEnd) {
            return if (bounded.hasPrefixOutside || bounded.hasSuffixOutside || start > 0 || end < cleaned.length) "…" else ""
        }

        val body = cleaned.substring(safeStart, safeEnd).trim()
        if (body.isEmpty()) {
            return if (bounded.hasPrefixOutside || bounded.hasSuffixOutside || safeStart > 0 || safeEnd < cleaned.length) "…" else ""
        }
        val prefix = if (bounded.hasPrefixOutside || safeStart > 0) "…" else ""
        val suffix = if (bounded.hasSuffixOutside || safeEnd < cleaned.length) "…" else ""
        return prefix + body + suffix
    }

    fun searchSessions(
        sessions: List<SecureConfigStore.StoredSessionRecord>,
        query: String,
        limit: Int = 20,
        offset: Int = 0,
        includeArchived: Boolean = false,
        activeAccount: PcSessionContextSupport.AgentHubAccountScope? = null,
    ): List<SessionSearchHit> = searchSessions(
        sessions = sessions,
        query = query,
        limit = limit,
        offset = offset,
        options = SessionSearchOptions(includeArchived = includeArchived),
        activeAccount = activeAccount,
    )

    fun searchSessions(
        sessions: List<SecureConfigStore.StoredSessionRecord>,
        query: String,
        limit: Int = 20,
        offset: Int = 0,
        options: SessionSearchOptions,
        activeAccount: PcSessionContextSupport.AgentHubAccountScope? = null,
    ): List<SessionSearchHit> {
        val clean = normalizeQueryWhitespace(query)
        if (clean.isEmpty()) return emptyList()
        val capped = limit.coerceIn(1, 100)
        val safeOffset = offset.coerceAtLeast(0)
        val role = options.role?.trim()?.lowercase(Locale.ROOT)?.takeIf { it.isNotEmpty() && it != "all" }
        val groupId = options.groupId?.trim()?.takeIf { it.isNotEmpty() }
        val modelId = options.modelId?.trim()?.takeIf { it.isNotEmpty() }
        val updatedAfterMs = options.updatedAfterMs
        val hitsPerSession = options.hitsPerSession.coerceIn(1, MAX_HITS_PER_SESSION)

        val candidates = sessions.filter { record ->
            (options.includeArchived || !record.archived) &&
                (groupId == null || record.groupId == groupId) &&
                (modelId == null || record.modelId == modelId) &&
                (updatedAfterMs == null || record.updatedAt >= updatedAfterMs)
        }
        if (candidates.isEmpty()) return emptyList()

        val ordered = candidates.sortedWith(
            compareByDescending<SecureConfigStore.StoredSessionRecord> { it.pinned }
                .thenByDescending { it.updatedAt }
                .thenBy { it.id },
        )

        val pageHits = ArrayList<SessionSearchHit>(capped)
        var matchedCount = 0

        for (record in ordered) {
            var sessionMatchCount = 0
            val hitCandidates = ArrayList<MessageHitCandidate>(hitsPerSession)
            val toolCallNames = if (activeAccount != null) {
                PcSessionContextSupport.buildToolCallNameIndex(record.messages)
            } else {
                emptyMap()
            }
            for (idx in record.messages.indices.reversed()) {
                val msg = record.messages[idx]
                if (!matchesMessageRole(msg.role, role)) continue
                val visibleContent = PcSessionContextSupport.visibleToolContentForAccount(
                    msg,
                    activeAccount,
                    toolCallNames,
                ) ?: continue
                val contentRange = findNormalizedRange(visibleContent, clean)
                val body: String?
                val hitRange: IntRange?
                if (contentRange != null) {
                    body = visibleContent
                    hitRange = contentRange
                } else {
                    val thinking = SessionStoreSupport.extractEffectiveThinking(msg)
                    val thinkingRange = findNormalizedRange(thinking, clean)
                    if (thinkingRange != null) {
                        body = thinking
                        hitRange = thinkingRange
                    } else {
                        body = null
                        hitRange = null
                    }
                }
                if (body != null && hitRange != null) {
                    sessionMatchCount += 1
                    if (hitCandidates.size < hitsPerSession) {
                        hitCandidates.add(MessageHitCandidate(idx, body, hitRange))
                    }
                }
            }
            val titleRange = if (sessionMatchCount == 0 && role == null) findNormalizedRange(record.title, clean) else null
            if (sessionMatchCount == 0 && titleRange == null) continue

            val matchPosition = matchedCount++
            if (matchPosition < safeOffset) continue

            val updatedIso = Instant.ofEpochMilli(record.updatedAt).toString()
            if (sessionMatchCount > 0) {
                val builtMatches = hitCandidates.map { candidate ->
                    val msg = record.messages[candidate.index]
                    val entryId = SessionStoreSupport.resolveSearchEntryId(record, candidate.index)
                        ?: msg.entryId.ifBlank { "${record.id}_msg_${candidate.index}" }
                    SessionSearchMatch(
                        entryId = entryId,
                        role = msg.role.trim().takeIf { it.isNotEmpty() },
                        snippet = extractSearchSnippetInternal(candidate.body, clean, 180, candidate.range),
                    )
                }
                val primary = builtMatches.first()
                pageHits.add(
                    SessionSearchHit(
                        sessionId = record.id,
                        title = record.title,
                        updatedAt = updatedIso,
                        snippet = primary.snippet,
                        entryId = primary.entryId,
                        role = primary.role,
                        matchCount = sessionMatchCount,
                        matches = if (hitsPerSession > 1) builtMatches else null,
                    ),
                )
            } else {
                val snippet = extractSearchSnippetInternal(record.title, clean, 180, titleRange)
                pageHits.add(
                    SessionSearchHit(
                        sessionId = record.id,
                        title = record.title,
                        updatedAt = updatedIso,
                        snippet = snippet,
                        entryId = null,
                        role = null,
                        matchCount = 1,
                        matches = if (hitsPerSession > 1) listOf(SessionSearchMatch(snippet = snippet)) else null,
                    ),
                )
            }
            if (pageHits.size >= capped) break
        }
        return pageHits
    }

    private fun isClusterJoinerOrModifier(codePoint: Int): Boolean =
        codePoint == ZWJ ||
            codePoint == VARIATION_SELECTOR_TEXT ||
            codePoint == VARIATION_SELECTOR_EMOJI ||
            codePoint in SKIN_TONE_START..SKIN_TONE_END

    private fun adjustStartBoundary(
        text: String,
        start: Int,
        end: Int,
        breakIterator: BreakIterator? = null,
    ): Int {
        if (start <= 0) return 0
        if (start >= end) return end
        val bi = breakIterator ?: BreakIterator.getCharacterInstance(Locale.ROOT).apply { setText(text) }
        var s = start
        if (!bi.isBoundary(s)) {
            val next = bi.following(s)
            s = if (next == BreakIterator.DONE) text.length else next
        }
        while (s < end) {
            if (Character.isLowSurrogate(text[s])) {
                s += 1
                continue
            }
            val cp = text.codePointAt(s)
            if (isClusterJoinerOrModifier(cp)) {
                s += Character.charCount(cp)
                if (cp == ZWJ && s < end) {
                    val joined = text.codePointAt(s)
                    s += Character.charCount(joined)
                }
                continue
            }
            if (s > 0 && text.codePointBefore(s) == ZWJ) {
                s += Character.charCount(cp)
                continue
            }
            break
        }
        return s.coerceAtMost(end)
    }

    private fun adjustEndBoundary(
        text: String,
        start: Int,
        end: Int,
        breakIterator: BreakIterator? = null,
    ): Int {
        if (end >= text.length) return text.length
        if (end <= start) return start
        val bi = breakIterator ?: BreakIterator.getCharacterInstance(Locale.ROOT).apply { setText(text) }
        var e = end
        if (!bi.isBoundary(e)) {
            val prev = bi.preceding(e)
            e = if (prev == BreakIterator.DONE) 0 else prev
        }
        while (e > start) {
            if (Character.isHighSurrogate(text[e - 1])) {
                e -= 1
                continue
            }
            val prevCp = text.codePointBefore(e)
            if (prevCp == ZWJ) {
                e -= Character.charCount(prevCp)
                continue
            }
            if (e < text.length) {
                val nextCp = text.codePointAt(e)
                if (isClusterJoinerOrModifier(nextCp)) {
                    e -= Character.charCount(prevCp)
                    continue
                }
            }
            break
        }
        return e.coerceAtLeast(start)
    }
}
