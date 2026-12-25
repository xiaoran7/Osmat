package dev.tanner.osmat.security

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.text.BreakIterator
import java.time.Instant
import java.util.Locale

/**
 * Deduplicated, archive-aware cross-session search and grapheme-safe snippet extraction
 * for Android standalone session storage.
 *
 * Author: Tanner
 */
internal object SessionSearchSupport {

    private val WHITESPACE_REGEX = Regex("\\s+")
    private const val ZWJ = 0x200D
    private const val VARIATION_SELECTOR_TEXT = 0xFE0E
    private const val VARIATION_SELECTOR_EMOJI = 0xFE0F
    private const val SKIN_TONE_START = 0x1F3FB
    private const val SKIN_TONE_END = 0x1F3FF

    data class SessionSearchHit(
        val sessionId: String,
        val title: String,
        val updatedAt: String,
        val snippet: String,
        val entryId: String? = null,
    ) {
        fun toJson(): JsonObject = buildJsonObject {
            put("sessionId", sessionId)
            put("title", title)
            put("updatedAt", updatedAt)
            put("snippet", snippet)
            if (!entryId.isNullOrBlank()) put("entryId", entryId)
        }
    }

    fun extractSearchSnippet(raw: String, query: String, maxLen: Int = 180): String {
        val cleaned = raw.replace(WHITESPACE_REGEX, " ").trim()
        if (cleaned.isEmpty() || maxLen <= 0) return ""
        if (cleaned.length <= maxLen) return cleaned

        val cleanQuery = query.replace(WHITESPACE_REGEX, " ").trim()
        var matchIdx = if (cleanQuery.isNotEmpty()) cleaned.indexOf(cleanQuery, ignoreCase = true) else -1
        var matchLen = if (matchIdx >= 0) cleanQuery.length else 0

        if (matchIdx < 0 && cleanQuery.isNotEmpty()) {
            val terms = cleanQuery.split(' ').filter { it.isNotEmpty() }.sortedByDescending { it.length }
            for (term in terms) {
                val idx = cleaned.indexOf(term, ignoreCase = true)
                if (idx >= 0) {
                    matchIdx = idx
                    matchLen = term.length
                    break
                }
            }
        }

        if (matchIdx < 0) {
            if (maxLen == 1) return "…"
            val safeEnd = adjustEndBoundary(cleaned, 0, (maxLen - 1).coerceAtMost(cleaned.length))
            return cleaned.substring(0, safeEnd).trimEnd() + "…"
        }

        val windowBefore = (maxLen - matchLen).coerceAtLeast(0) / 3
        var start = (matchIdx - windowBefore).coerceAtLeast(0)
        var end = (start + maxLen).coerceAtMost(cleaned.length)
        if (end - start < maxLen) {
            start = (end - maxLen).coerceAtLeast(0)
        }

        while (true) {
            val hasPrefix = start > 0
            val hasSuffix = end < cleaned.length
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

        val safeStart = if (start > 0) adjustStartBoundary(cleaned, start, end) else 0
        val safeEnd = if (end < cleaned.length) adjustEndBoundary(cleaned, safeStart, end) else cleaned.length
        if (safeStart >= safeEnd) {
            return if (start > 0 || end < cleaned.length) "…" else ""
        }

        val body = cleaned.substring(safeStart, safeEnd).trim()
        if (body.isEmpty()) {
            return if (safeStart > 0 || safeEnd < cleaned.length) "…" else ""
        }
        val prefix = if (safeStart > 0) "…" else ""
        val suffix = if (safeEnd < cleaned.length) "…" else ""
        return prefix + body + suffix
    }

    fun searchSessions(
        sessions: List<SecureConfigStore.StoredSessionRecord>,
        query: String,
        limit: Int = 20,
        offset: Int = 0,
        includeArchived: Boolean = false,
        activeAccount: PcSessionContextSupport.AgentHubAccountScope? = null,
    ): List<SessionSearchHit> {
        val clean = query.trim()
        if (clean.isEmpty()) return emptyList()
        val capped = limit.coerceIn(1, 100)
        val safeOffset = offset.coerceAtLeast(0)
        val candidates = if (includeArchived) sessions else sessions.filterNot { it.archived }
        if (candidates.isEmpty()) return emptyList()

        val ordered = candidates.sortedWith(
            compareByDescending<SecureConfigStore.StoredSessionRecord> { it.pinned }
                .thenByDescending { it.updatedAt }
                .thenBy { it.id },
        )

        val pageHits = ArrayList<SessionSearchHit>(capped)
        var matchedCount = 0

        for (record in ordered) {
            var matchedIdx = -1
            var matchedBody: String? = null
            val toolCallNames = if (activeAccount != null) {
                PcSessionContextSupport.buildToolCallNameIndex(record.messages)
            } else {
                emptyMap()
            }
            for (idx in record.messages.indices.reversed()) {
                val msg = record.messages[idx]
                val visibleContent = PcSessionContextSupport.visibleToolContentForAccount(
                    msg,
                    activeAccount,
                    toolCallNames,
                ) ?: continue
                val body = when {
                    visibleContent.contains(clean, ignoreCase = true) -> visibleContent
                    else -> {
                        val thinking = SessionStoreSupport.extractEffectiveThinking(msg)
                        if (thinking.contains(clean, ignoreCase = true)) thinking else null
                    }
                }
                if (body != null) {
                    matchedIdx = idx
                    matchedBody = body
                    break
                }
            }
            val titleMatched = matchedBody == null && record.title.contains(clean, ignoreCase = true)
            if (matchedBody == null && !titleMatched) continue

            val matchPosition = matchedCount++
            if (matchPosition < safeOffset) continue

            val updatedIso = Instant.ofEpochMilli(record.updatedAt).toString()
            if (matchedBody != null) {
                val refs = SessionStoreSupport.projectEntries(record)
                var fallbackRef: SessionStoreSupport.ProjectedEntryRef? = null
                var nonToolRef: SessionStoreSupport.ProjectedEntryRef? = null
                for (ref in refs) {
                    if (ref.messageIndex != matchedIdx) continue
                    if (fallbackRef == null) fallbackRef = ref
                    if (ref.kind != "tool_call") {
                        nonToolRef = ref
                        break
                    }
                }
                val entryId = (nonToolRef ?: fallbackRef)?.entryId
                    ?: record.messages[matchedIdx].entryId.ifBlank { "${record.id}_msg_$matchedIdx" }
                pageHits.add(
                    SessionSearchHit(
                        sessionId = record.id,
                        title = record.title,
                        updatedAt = updatedIso,
                        snippet = extractSearchSnippet(matchedBody, clean),
                        entryId = entryId,
                    ),
                )
            } else {
                pageHits.add(
                    SessionSearchHit(
                        sessionId = record.id,
                        title = record.title,
                        updatedAt = updatedIso,
                        snippet = extractSearchSnippet(record.title, clean),
                        entryId = null,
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

    private fun adjustStartBoundary(text: String, start: Int, end: Int): Int {
        if (start <= 0) return 0
        if (start >= end) return end
        val bi = BreakIterator.getCharacterInstance(Locale.ROOT)
        bi.setText(text)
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

    private fun adjustEndBoundary(text: String, start: Int, end: Int): Int {
        if (end >= text.length) return text.length
        if (end <= start) return start
        val bi = BreakIterator.getCharacterInstance(Locale.ROOT)
        bi.setText(text)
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
