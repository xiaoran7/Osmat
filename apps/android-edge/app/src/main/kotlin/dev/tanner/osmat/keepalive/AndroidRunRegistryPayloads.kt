package dev.tanner.osmat.keepalive

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Cohesive JSON payload builders for [AndroidRunRegistry] events and snapshots.
 *
 * Author: Tanner
 */
internal object AndroidRunRegistryPayloads {
    fun buildApprovalNeededJson(
        runId: String,
        sessionId: String,
        turn: Int,
        approvalId: String,
        toolCallId: String,
        toolName: String,
        input: JsonObject,
        code: String,
        reason: String,
        risk: String,
    ): String = buildJsonObject {
        put("type", "approval_needed")
        put("runId", runId)
        put("sessionId", sessionId)
        put("turn", turn)
        put("approvalId", approvalId)
        put("toolCallId", toolCallId)
        put("toolName", toolName)
        put("input", input)
        put("code", code)
        put("reason", reason)
        put("risk", risk)
    }.toString()

    fun buildApprovalResolvedJson(
        runId: String,
        sessionId: String,
        turn: Int,
        approvalId: String,
        toolCallId: String,
        toolName: String,
        approved: Boolean,
    ): String = buildJsonObject {
        put("type", "approval_resolved")
        put("runId", runId)
        put("sessionId", sessionId)
        put("turn", turn)
        put("approvalId", approvalId)
        put("toolCallId", toolCallId)
        put("toolName", toolName)
        put("approved", approved)
    }.toString()

    fun buildActiveRunJson(entry: AndroidRunRegistry.ActiveRunEntry): JsonObject {
        val pending = entry.pendingApproval
        return buildJsonObject {
            put("runId", entry.runId)
            put("sessionId", entry.sessionId)
            put("status", entry.status)
            put("startedAt", entry.startedAtIso)
            put("finished", entry.finished)
            put("lastSeq", entry.lastSeq)
            if (pending != null) put("pendingApproval", pending.toPublicJson()) else put("pendingApproval", JsonNull)
        }
    }

    fun buildTerminalRunErrorJson(
        runId: String,
        sessionId: String,
        code: String,
        msg: String,
        aborted: Boolean,
    ): String = buildJsonObject {
        put("type", "run_error")
        put("ok", false)
        put("runId", runId)
        put("sessionId", sessionId)
        put("turn", 0)
        put("code", code)
        if (aborted) put("aborted", true)
        put("message", msg)
        put("error", msg)
    }.toString()
}
