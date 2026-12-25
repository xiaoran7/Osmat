package dev.tanner.osmat.keepalive

private data class ParsedAgentHubSessionKey(
    val runnerId: String,
    val hubSessionId: String,
)

private fun parseAgentHubSessionKey(cleanKey: String): ParsedAgentHubSessionKey? {
    if (cleanKey.startsWith("ah::")) {
        val hubSessionId = cleanKey.removePrefix("ah::").trim()
        return if (hubSessionId.isNotEmpty()) ParsedAgentHubSessionKey("", hubSessionId) else null
    }
    val sep = cleanKey.indexOf("::", startIndex = 3)
    if (sep < 0) return null
    val runnerId = cleanKey.substring(3, sep).trim()
    val hubSessionId = cleanKey.substring(sep + 2).trim()
    return if (hubSessionId.isNotEmpty()) ParsedAgentHubSessionKey(runnerId, hubSessionId) else null
}

/**
 * Symmetric session-key matcher shared across foreground suppression, notification-shade cleanup,
 * completion deduplication, and [RemoteWorkMonitor].
 *
 * Matches trimmed exact keys, and matches runnerless `ah::<hubSessionId>` against
 * runner-qualified `ah:<runnerId>::<hubSessionId>` when both share a non-blank `hubSessionId`.
 * Rejects distinct explicit runners and malformed blank `ah:` keys.
 */
internal fun matchesAgentHubSessionKey(first: String?, second: String?): Boolean {
    val a = first?.trim().orEmpty()
    val b = second?.trim().orEmpty()
    if (a.isEmpty() || b.isEmpty()) return false
    val aIsAh = a.startsWith("ah:")
    val bIsAh = b.startsWith("ah:")
    if (!aIsAh && !bIsAh) return a == b
    if (!aIsAh || !bIsAh) return false
    val parsedA = parseAgentHubSessionKey(a) ?: return false
    val parsedB = parseAgentHubSessionKey(b) ?: return false
    if (parsedA.hubSessionId != parsedB.hubSessionId) return false
    return parsedA.runnerId.isEmpty() || parsedB.runnerId.isEmpty() || parsedA.runnerId == parsedB.runnerId
}
