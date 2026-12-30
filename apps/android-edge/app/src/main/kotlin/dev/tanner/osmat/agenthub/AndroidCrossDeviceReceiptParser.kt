package dev.tanner.osmat.agenthub

import dev.tanner.osmat.keepalive.parseObjectOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.Locale

/**
 * Pure command receipt normalization for [AndroidCrossDevicePcClient.submitRunnerCommand].
 * Unwraps nested Cloud Gateway `ack["receipt"]` payloads and classifies accepted, rejected,
 * failed, cancelled, and indeterminate outcomes with parity to `apps/server/src/local-runner-protocol.ts`
 * (`normalizeCommandReceiptResponse`) and `apps/server/src/cross-device-pc-actions.ts`.
 *
 * Author: Tanner
 */
internal object AndroidCrossDeviceReceiptParser {

    private const val CODE_OUTCOME_UNKNOWN = "COMMAND_OUTCOME_UNKNOWN"
    private const val MSG_OUTCOME_UNKNOWN = "Use read_session with this commandId before retrying."

    fun parseCommandReceipt(
        res: AgentHubGatewayClient.GatewayCallResult,
        json: Json,
        runnerId: String,
        hubId: String,
        cmdId: String,
        cursor: Long,
        workspaceId: String? = null,
    ): AndroidCrossDevicePcClient.PcToolExecutionResult {
        val cleanWorkspaceId = workspaceId?.trim()?.takeIf { it.isNotEmpty() }
        val ack = if (res.ok) json.parseObjectOrNull(res.bodyJson) else null
        if (ack == null) {
            return indeterminateResult(res, runnerId, hubId, cmdId, cursor, cleanWorkspaceId)
        }

        val receipt = ack["receipt"].asJsonObjectOrNull() ?: ack
        val rawStatus = receipt["status"].asStringOrNull()?.trim()?.lowercase(Locale.US).orEmpty()
        val reportedStatus = if (rawStatus == "canceled") "cancelled" else rawStatus
        val envelopeOkFalse = ack["ok"].asBooleanOrNull() == false
        val envelopeError = ack["error"].asStringOrNull()?.trim().orEmpty()
        val envelopeIndeterminate =
            ack["indeterminate"].asBooleanOrNull() == true ||
                envelopeError.equals("indeterminate", ignoreCase = true)

        val envelopeId = ack["client_cmd_id"].asStringOrNull()?.trim().orEmpty()
        val receiptId = receipt["client_cmd_id"].asStringOrNull()?.trim().orEmpty()
        if (reportedStatus == "indeterminate" || envelopeIndeterminate ||
            (envelopeId.isNotEmpty() && envelopeId != cmdId) ||
            (receiptId.isNotEmpty() && receiptId != cmdId)
        ) {
            return indeterminateResult(res, runnerId, hubId, cmdId, cursor, cleanWorkspaceId)
        }

        if (reportedStatus == "rejected" || reportedStatus == "failed" || reportedStatus == "cancelled" || envelopeOkFalse) {
            val resolvedStatus = when (reportedStatus) {
                "rejected", "failed", "cancelled" -> reportedStatus
                else -> "rejected"
            }
            val defaultCode = when (resolvedStatus) {
                "failed" -> "command_failed"
                "cancelled" -> "command_cancelled"
                else -> "command_rejected"
            }
            val code = receipt["code"].asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                ?: receipt["error"].asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                ?: ack["code"].asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                ?: envelopeError.takeIf { it.isNotEmpty() }
                ?: defaultCode
            val message = receipt["message"].asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                ?: ack["message"].asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                ?: code
            val httpStatus = if (isConflictCode(code)) 409 else 400
            val payload = buildJsonObject {
                put("ok", false)
                put("status", resolvedStatus)
                put("code", code)
                put("message", message)
                put("runnerId", runnerId)
                put("hubSessionId", hubId)
                put("commandId", cmdId)
                put("cursor", cursor)
                cleanWorkspaceId?.let { put("workspaceId", it) }
            }.toString()
            return AndroidCrossDevicePcClient.PcToolExecutionResult(
                ok = false,
                bodyJson = payload,
                httpStatus = httpStatus,
                retryAfter = null,
            )
        }

        val validQueued = reportedStatus == "queued" && (receiptId == cmdId || envelopeId == cmdId)
        val validAccepted = reportedStatus == "accepted" || reportedStatus == "running" || reportedStatus == "succeeded"

        if (!validQueued && !validAccepted) {
            return indeterminateResult(res, runnerId, hubId, cmdId, cursor, cleanWorkspaceId)
        }

        val payload = buildJsonObject {
            put("ok", true)
            put("status", reportedStatus)
            put("runnerId", runnerId)
            put("hubSessionId", hubId)
            put("commandId", cmdId)
            put("cursor", cursor)
            cleanWorkspaceId?.let { put("workspaceId", it) }
        }.toString()
        return AndroidCrossDevicePcClient.PcToolExecutionResult(
            ok = true,
            bodyJson = payload,
            httpStatus = 200,
            retryAfter = null,
        )
    }

    internal fun isConflictCode(code: String): Boolean = when (code.trim().lowercase(Locale.US)) {
        "host_generation_mismatch",
        "stale_host_generation",
        "turn_changed",
        "turn_not_active",
        -> true
        else -> false
    }

    private fun indeterminateResult(
        res: AgentHubGatewayClient.GatewayCallResult,
        runnerId: String,
        hubId: String,
        cmdId: String,
        cursor: Long,
        workspaceId: String? = null,
    ): AndroidCrossDevicePcClient.PcToolExecutionResult {
        val cleanWorkspaceId = workspaceId?.trim()?.takeIf { it.isNotEmpty() }
        val payload = buildJsonObject {
            put("ok", false)
            put("status", "indeterminate")
            put("code", CODE_OUTCOME_UNKNOWN)
            put("message", MSG_OUTCOME_UNKNOWN)
            put("runnerId", runnerId)
            put("hubSessionId", hubId)
            put("commandId", cmdId)
            put("cursor", cursor)
            cleanWorkspaceId?.let { put("workspaceId", it) }
        }.toString()
        return AndroidCrossDevicePcClient.PcToolExecutionResult(
            ok = false,
            bodyJson = payload,
            httpStatus = res.status.takeIf { it in 400..599 },
            retryAfter = res.retryAfter,
        )
    }
}
