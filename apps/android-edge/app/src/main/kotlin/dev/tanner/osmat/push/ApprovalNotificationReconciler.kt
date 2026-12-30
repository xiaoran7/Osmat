package dev.tanner.osmat.push

import android.content.Context
import dev.tanner.osmat.keepalive.isRunnerlessAgentHubSessionKey
import dev.tanner.osmat.keepalive.matchesAgentHubSessionKey

/**
 * Provides session+turn scoped key matching for approval/question tombstones and
 * approval deduplication, plus active notification discovery and gateway snapshot
 * reconciliation for `cancel_approval` pushes (including legacy sessionless payloads).
 *
 * Author: Tanner
 */
internal object ApprovalNotificationReconciler {

    internal fun cancelTombstoneKey(
        kind: String?,
        targetId: String?,
        sessionKey: String? = null,
        turnId: String? = null,
    ): String? {
        val cleanKind = kind?.trim()?.lowercase().orEmpty()
        val cleanTarget = targetId?.trim().orEmpty()
        if (cleanKind.isEmpty() || cleanTarget.isEmpty()) return null
        if (cleanKind == "question" || cleanKind == "approval") {
            val cleanSession = sessionKey?.trim().orEmpty()
            val cleanTurn = turnId?.trim().orEmpty()
            if (cleanSession.isNotEmpty() || cleanTurn.isNotEmpty()) {
                return "cancel\u0000$cleanKind\u0000$cleanSession\u0000$cleanTurn\u0000$cleanTarget"
            }
        }
        return "cancel:$cleanKind:$cleanTarget"
    }

    internal fun matchesScopedTombstoneEntry(
        entryKey: String,
        kind: String,
        targetId: String,
        sessionKey: String,
        turnId: String,
    ): Boolean {
        if (entryKey == "cancel:$kind:$targetId") return true
        val prefix = "cancel\u0000$kind\u0000"
        if (!entryKey.startsWith(prefix)) return false
        val parts = entryKey.split('\u0000')
        if (parts.size != 5 || parts[4] != targetId) return false
        val entrySession = parts[2]
        val entryTurn = parts[3]
        if (sessionKey.isEmpty() && turnId.isEmpty()) return true
        val sessionMatches = entrySession.isEmpty() ||
            (sessionKey.isNotEmpty() && matchesAgentHubSessionKey(entrySession, sessionKey))
        val turnMatches = entryTurn.isEmpty() || turnId.isEmpty() || entryTurn == turnId
        return sessionMatches && turnMatches
    }

    internal fun approvalDedupKey(approvalId: String, sessionKey: String, turnId: String): String =
        "approval\u0000$sessionKey\u0000$turnId\u0000$approvalId"

    internal fun matchesApprovalDedupEntry(
        entryKey: String,
        approvalId: String,
        sessionKey: String,
        turnId: String,
    ): Boolean {
        if (!entryKey.startsWith("approval\u0000")) return false
        val parts = entryKey.split('\u0000')
        if (parts.size != 4 || parts[3] != approvalId) return false
        val entrySession = parts[1]
        val entryTurn = parts[2]
        val sessionMatches = when {
            entrySession.isEmpty() && sessionKey.isEmpty() -> true
            entrySession.isNotEmpty() && sessionKey.isNotEmpty() -> matchesAgentHubSessionKey(entrySession, sessionKey)
            else -> false
        }
        val turnMatches = entryTurn.isEmpty() || turnId.isEmpty() || entryTurn == turnId
        return sessionMatches && turnMatches
    }

    internal data class CancelPlan(
        val cancelIds: Set<Int>,
        val tombstoneSessionKey: String?,
        val tombstoneTurnId: String,
        val ambiguousEntries: List<AgentHubFcmPayloadHandler.ActiveNotificationEntry>,
    )

    internal fun approvalNotificationKey(approvalId: String, sessionKey: String? = null, turnId: String? = null): String {
        val cleanId = approvalId.trim()
        val cleanSession = sessionKey?.trim().orEmpty()
        val cleanTurn = turnId?.trim().orEmpty()
        return if (cleanSession.isEmpty() && cleanTurn.isEmpty()) {
            "ah:approval:$cleanId"
        } else {
            "ah:approval:$cleanSession:$cleanTurn:$cleanId"
        }
    }

    internal fun planApprovalCancel(
        approvalId: String,
        initialNotifId: Int,
        sessionKey: String?,
        turnId: String,
        activeEntries: Iterable<AgentHubFcmPayloadHandler.ActiveNotificationEntry>,
    ): CancelPlan {
        val cancelIds = linkedSetOf(initialNotifId)
        val resolution = resolveCancelTargets(approvalId, sessionKey, turnId, activeEntries)
        cancelIds.addAll(resolution.cancelIds)
        if (!sessionKey.isNullOrBlank() && turnId.isNotEmpty()) {
            cancelIds.add(AgentHubFcmPayloadHandler.approvalNotificationId(approvalId, sessionKey))
        }
        cancelIds.add(AgentHubFcmPayloadHandler.approvalNotificationId(approvalId))
        val resolvedSession = if (
            resolution.ambiguousEntries.isEmpty() &&
            (sessionKey.isNullOrBlank() || isRunnerlessAgentHubSessionKey(sessionKey)) &&
            !resolution.matchedSessionKey.isNullOrBlank()
        ) {
            resolution.matchedSessionKey
        } else {
            sessionKey
        }
        val resolvedTurn = if (resolution.ambiguousEntries.isEmpty() && turnId.isEmpty() && !resolution.matchedTurnId.isNullOrBlank()) {
            resolution.matchedTurnId
        } else {
            turnId
        }
        return CancelPlan(cancelIds, resolvedSession, resolvedTurn, resolution.ambiguousEntries)
    }

    internal fun resolveCancelTargets(
        approvalId: String,
        sessionKey: String?,
        turnId: String,
        activeEntries: Iterable<AgentHubFcmPayloadHandler.ActiveNotificationEntry>,
    ): InterventionNotificationReconciler.CancelResolution =
        InterventionNotificationReconciler.resolveCancelTargets(
            config = InterventionNotificationReconciler.APPROVAL,
            targetId = approvalId,
            sessionKey = sessionKey,
            turnId = turnId,
            activeEntries = activeEntries,
        )

    internal fun resolveCanceledEntriesFromSnapshot(
        approvalId: String,
        entries: List<AgentHubFcmPayloadHandler.ActiveNotificationEntry>,
        sessionsPayload: String?,
        fetchHello: (String) -> String? = { null },
    ): List<AgentHubFcmPayloadHandler.ActiveNotificationEntry> =
        InterventionNotificationReconciler.resolveCanceledEntriesFromSnapshot(
            config = InterventionNotificationReconciler.APPROVAL,
            targetId = approvalId,
            entries = entries,
            sessionsPayload = sessionsPayload,
            fetchHello = fetchHello,
        )

    internal fun reconcileAsync(
        context: Context,
        approvalId: String,
        entries: List<AgentHubFcmPayloadHandler.ActiveNotificationEntry>,
        cancelNotification: (Context, Int) -> Boolean,
        onResolvedRemoteCancel: (String, String?, String) -> Unit = InterventionNotificationReconciler.APPROVAL.onRemoteCancelled,
    ) {
        InterventionNotificationReconciler.reconcileAsync(
            config = InterventionNotificationReconciler.APPROVAL,
            context = context,
            targetId = approvalId,
            entries = entries,
            cancelNotification = cancelNotification,
            onRemoteCancelled = onResolvedRemoteCancel,
        )
    }
}
