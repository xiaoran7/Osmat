package dev.tanner.osmat.keepalive

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject

/**
 * Shared query-flag and session branch/patch request-body parsing helpers for
 * [LoopbackSessionAndRunRoutes].
 *
 * Author: Tanner
 */
internal object SessionBranchPatchSupport {

    internal data class ParsedBranchRequest(
        val entryId: String,
        val beforeEntry: Boolean,
        val newSessionId: String?,
        val newTitle: String?,
        val groupId: String?,
    )

    fun isTruthyQueryFlag(raw: String?): Boolean =
        raw == "1" || raw.equals("true", ignoreCase = true)

    fun parseGroupIdPatch(body: JsonObject): String? = when {
        !body.containsKey("groupId") -> null
        body["groupId"] is JsonNull -> ""
        else -> body["groupId"].strOrNull()?.trim() ?: ""
    }

    fun parseBranchRequest(body: JsonObject): ParsedBranchRequest? {
        val before = body["beforeEntryId"].strOrNull()?.trim()
        if (before != null && before.isEmpty()) return null
        return ParsedBranchRequest(
            entryId = before ?: body["entryId"].strOrNull().orEmpty(),
            beforeEntry = before != null,
            newSessionId = body["newSessionId"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() },
            newTitle = body["newTitle"].strOrNull() ?: body["title"].strOrNull(),
            groupId = parseGroupIdPatch(body),
        )
    }
}
