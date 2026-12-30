package dev.tanner.osmat.push

import android.content.Context

/**
 * Discovers active scoped question notifications for `cancel_question` pushes
 * (including real upstream sessionless `{type: "cancel_question", question_id}`
 * payloads after app restart) and reconciles ambiguous multi-session matches
 * against the AgentHub gateway snapshot.
 *
 * Author: Tanner
 */
internal object QuestionNotificationReconciler {

    internal fun resolveCancelTargets(
        questionId: String,
        sessionKey: String?,
        turnId: String,
        activeEntries: Iterable<AgentHubFcmPayloadHandler.ActiveNotificationEntry>,
    ): InterventionNotificationReconciler.CancelResolution =
        InterventionNotificationReconciler.resolveCancelTargets(
            config = InterventionNotificationReconciler.QUESTION,
            targetId = questionId,
            sessionKey = sessionKey,
            turnId = turnId,
            activeEntries = activeEntries,
        )

    internal fun resolveMatchedSessionKey(
        cleanSession: String,
        matched: List<AgentHubFcmPayloadHandler.ActiveNotificationEntry>,
    ): String? =
        InterventionNotificationReconciler.resolveMatchedSessionKey(cleanSession, matched)

    internal fun isSingleSessionScope(entries: List<AgentHubFcmPayloadHandler.ActiveNotificationEntry>): Boolean =
        InterventionNotificationReconciler.isSingleSessionScope(entries)

    internal fun resolveCanceledEntriesFromSnapshot(
        questionId: String,
        entries: List<AgentHubFcmPayloadHandler.ActiveNotificationEntry>,
        sessionsPayload: String?,
        fetchHello: (String) -> String? = { null },
    ): List<AgentHubFcmPayloadHandler.ActiveNotificationEntry> =
        InterventionNotificationReconciler.resolveCanceledEntriesFromSnapshot(
            config = InterventionNotificationReconciler.QUESTION,
            targetId = questionId,
            entries = entries,
            sessionsPayload = sessionsPayload,
            fetchHello = fetchHello,
        )

    internal fun reconcileAsync(
        context: Context,
        questionId: String,
        entries: List<AgentHubFcmPayloadHandler.ActiveNotificationEntry>,
        cancelNotification: (Context, Int) -> Boolean,
        onResolvedRemoteCancel: (String, String?, String) -> Unit = InterventionNotificationReconciler.QUESTION.onRemoteCancelled,
    ) {
        InterventionNotificationReconciler.reconcileAsync(
            config = InterventionNotificationReconciler.QUESTION,
            context = context,
            targetId = questionId,
            entries = entries,
            cancelNotification = cancelNotification,
            onRemoteCancelled = onResolvedRemoteCancel,
        )
    }
}
