package dev.tanner.osmat.keepalive

import android.app.KeyguardManager
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Bundle
import androidx.core.app.NotificationCompat
import dev.tanner.osmat.R
import dev.tanner.osmat.privilege.ShizukuBinderManager
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Handles inline lockscreen / notification approval actions and the persistent
 * `"停止控屏"` (`ACTION_EMERGENCY_STOP`) atomic Shizuku kill switch dispatched
 * from [OsmatKeepAliveService].
 *
 * Author: Tanner
 */
class ApprovalActionReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return

        if (action == ACTION_EMERGENCY_STOP) {
            handleEmergencyStop(
                triggerKillSwitch = { ShizukuBinderManager.triggerEmergencyKillSwitch(context) },
                abortActiveRuns = { reason -> OsmatKeepAliveService.abortAllActiveRuns(reason) },
                publish = { event, payload -> OsmatKeepAliveService.sharedStreamHub.publish(event, payload) },
            )
            return
        }

        if (action != ACTION_APPROVE && action != ACTION_DENY) return

        val approvalId = intent.getStringExtra(EXTRA_APPROVAL_ID)?.trim().orEmpty()
        if (approvalId.isEmpty()) return
        val sessionId = intent.getStringExtra(EXTRA_SESSION_ID)?.trim()?.takeIf { it.isNotEmpty() }
        val runId = intent.getStringExtra(EXTRA_RUN_ID)?.trim()?.takeIf { it.isNotEmpty() }
        val notifId = intent.getIntExtra(EXTRA_NOTIFICATION_ID, DEFAULT_APPROVAL_NOTIF_ID)
        val keyguardLocked = runCatching {
            context.getSystemService(KeyguardManager::class.java)?.isKeyguardLocked == true
        }.getOrDefault(true)

        handleInlineDecision(
            action = action,
            approvalId = approvalId,
            notifId = notifId,
            keyguardLocked = keyguardLocked,
            sessionId = sessionId,
            runId = runId,
            resolve = { id, approved, allowInSession, reason, scopeSessionId, scopeRunId ->
                OsmatKeepAliveService.resolveInlineApproval(
                    approvalId = id,
                    approved = approved,
                    allowInSession = allowInSession,
                    reason = reason,
                    sessionId = scopeSessionId,
                    runId = scopeRunId,
                )
            },
            publish = { event, payload ->
                OsmatKeepAliveService.sharedStreamHub.publish(event, payload)
            },
            cancelNotification = { id ->
                runCatching {
                    context.getSystemService(NotificationManager::class.java)?.cancel(id)
                }
            },
            postFeedback = { feedback ->
                postFeedbackNotification(context, feedback)
            },
        )
    }

    private fun postFeedbackNotification(context: Context, feedback: InlineFeedback) {
        val nm = OsmatNotificationHelper.ensureAlertChannel(context) ?: return
        val (titleRes, bodyRes) = feedbackStringRes(feedback.kind)
        val title = context.getString(titleRes)
        val body = context.getString(bodyRes)
        val contentPi = PendingIntent.getActivity(
            context,
            OsmatKeepAliveService.inlineApprovalContentRequestCode(feedback.approvalId),
            OsmatKeepAliveService.buildInlineApprovalContentIntent(context, feedback.sessionId),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val inlineExtras = OsmatKeepAliveService.buildInlineApprovalExtrasMap(feedback.sessionId)
        val builder = OsmatNotificationHelper.applyOsmaBrand(
            context,
            NotificationCompat.Builder(context, OsmatNotificationHelper.ALERT_CHANNEL_ID),
        )
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(
                NotificationCompat.BigTextStyle()
                    .setBigContentTitle(title)
                    .bigText(body),
            )
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setOnlyAlertOnce(true)
            .setWhen(System.currentTimeMillis())
            .setShowWhen(true)
            .setOngoing(false)
            .setAutoCancel(true)
            .setContentIntent(contentPi)
            .apply {
                if (inlineExtras.isNotEmpty()) {
                    addExtras(
                        Bundle().apply {
                            inlineExtras.forEach { (key, value) -> putString(key, value) }
                        },
                    )
                }
            }

        if (feedback.kind.includeRetryActions) {
            val approvePi = OsmatKeepAliveService.buildDecisionPendingIntent(
                context = context,
                action = ACTION_APPROVE,
                approvalId = feedback.approvalId,
                notifId = feedback.notifId,
                requestCode = OsmatKeepAliveService.inlineApprovalApproveRequestCode(feedback.approvalId),
                sessionId = feedback.sessionId,
                runId = feedback.runId,
            )
            val denyPi = OsmatKeepAliveService.buildDecisionPendingIntent(
                context = context,
                action = ACTION_DENY,
                approvalId = feedback.approvalId,
                notifId = feedback.notifId,
                requestCode = OsmatKeepAliveService.inlineApprovalDenyRequestCode(feedback.approvalId),
                sessionId = feedback.sessionId,
                runId = feedback.runId,
            )
            builder
                .addAction(
                    OsmatKeepAliveService.buildInlineApproveAction(
                        context.getString(R.string.approval_action_approve),
                        approvePi,
                    ),
                )
                .addAction(
                    OsmatKeepAliveService.buildInlineDenyAction(
                        context.getString(R.string.approval_action_deny),
                        denyPi,
                    ),
                )
        } else {
            builder.addAction(
                NotificationCompat.Action.Builder(
                    0,
                    context.getString(R.string.approval_action_open_app),
                    contentPi,
                ).build(),
            )
        }

        nm.notify(feedback.notifId, builder.build())
    }

    internal enum class FeedbackKind(
        val code: String,
        val includeRetryActions: Boolean,
    ) {
        LOCKSCREEN_UNLOCK_REQUIRED("USER_UNLOCK_REQUIRED", includeRetryActions = true),
        SERVICE_UNAVAILABLE("SERVICE_UNAVAILABLE", includeRetryActions = true),
        SCOPE_MISMATCH("SCOPE_MISMATCH", includeRetryActions = false),
        AMBIGUOUS_TARGET("AMBIGUOUS_TOOL_CALL_ID", includeRetryActions = false),
        NOT_FOUND("APPROVAL_NOT_FOUND", includeRetryActions = false),
    }

    internal data class InlineFeedback(
        val kind: FeedbackKind,
        val notifId: Int,
        val approvalId: String,
        val sessionId: String?,
        val runId: String?,
    )

    internal class RecentInlineResolutionTracker(
        private val ttlMs: Long = RECENT_RESOLUTION_TTL_MS,
        private val maxEntries: Int = MAX_RECENT_RESOLUTIONS,
    ) {
        private data class Entry(
            val resolvedApprovalId: String,
            val requestedApprovalId: String,
            val sessionId: String?,
            val runId: String?,
            val resolvedAtMs: Long,
        )

        private val lock = Any()
        private val entries = ArrayDeque<Entry>()

        fun record(
            resolvedApprovalId: String,
            requestedApprovalId: String,
            sessionId: String?,
            runId: String?,
            nowMs: Long,
        ) = synchronized(lock) {
            pruneLocked(nowMs)
            entries.addLast(
                Entry(
                    resolvedApprovalId = resolvedApprovalId,
                    requestedApprovalId = requestedApprovalId,
                    sessionId = sessionId,
                    runId = runId,
                    resolvedAtMs = nowMs,
                ),
            )
            while (entries.size > maxEntries) {
                entries.removeFirst()
            }
        }

        fun wasRecentlyResolved(
            approvalId: String,
            sessionId: String?,
            runId: String?,
            nowMs: Long,
        ): Boolean = synchronized(lock) {
            pruneLocked(nowMs)
            entries.any { entry ->
                (entry.resolvedApprovalId == approvalId || entry.requestedApprovalId == approvalId) &&
                    (sessionId == null || entry.sessionId == sessionId) &&
                    (runId == null || entry.runId == runId)
            }
        }

        private fun pruneLocked(nowMs: Long) {
            val iterator = entries.iterator()
            while (iterator.hasNext()) {
                val entry = iterator.next()
                if (nowMs < entry.resolvedAtMs || nowMs - entry.resolvedAtMs > ttlMs) {
                    iterator.remove()
                }
            }
        }
    }

    companion object {
        const val ACTION_EMERGENCY_STOP = "dev.tanner.osmat.ACTION_EMERGENCY_STOP"
        const val ACTION_APPROVE = "dev.tanner.osmat.action.APPROVAL_APPROVE"
        const val ACTION_DENY = "dev.tanner.osmat.action.APPROVAL_DENY"
        const val EXTRA_APPROVAL_ID = "approval_id"
        const val EXTRA_SESSION_ID = "session_id"
        const val EXTRA_RUN_ID = "run_id"
        const val EXTRA_NOTIFICATION_ID = "notification_id"
        const val DEFAULT_APPROVAL_NOTIF_ID = OsmatKeepAliveService.INLINE_APPROVAL_NOTIF_ID_BASE
        internal const val RECENT_RESOLUTION_TTL_MS = 10_000L
        internal const val MAX_RECENT_RESOLUTIONS = 64

        private val defaultRecentInlineResolutions = RecentInlineResolutionTracker()

        internal fun feedbackStringRes(kind: FeedbackKind): Pair<Int, Int> = when (kind) {
            FeedbackKind.LOCKSCREEN_UNLOCK_REQUIRED ->
                R.string.approval_feedback_unlock_title to R.string.approval_feedback_unlock_body
            FeedbackKind.SERVICE_UNAVAILABLE ->
                R.string.approval_feedback_service_unavailable_title to R.string.approval_feedback_service_unavailable_body
            FeedbackKind.SCOPE_MISMATCH ->
                R.string.approval_feedback_scope_mismatch_title to R.string.approval_feedback_scope_mismatch_body
            FeedbackKind.AMBIGUOUS_TARGET ->
                R.string.approval_feedback_ambiguous_title to R.string.approval_feedback_ambiguous_body
            FeedbackKind.NOT_FOUND ->
                R.string.approval_feedback_not_found_title to R.string.approval_feedback_not_found_body
        }

        internal fun classifyFailure(result: AndroidRunRegistry.ResolveApprovalResult): FeedbackKind =
            when (result.conflict) {
                OsmatKeepAliveService.CONFLICT_SERVICE_UNAVAILABLE -> FeedbackKind.SERVICE_UNAVAILABLE
                "scope_mismatch" -> FeedbackKind.SCOPE_MISMATCH
                "ambiguous_tool_call_id" -> FeedbackKind.AMBIGUOUS_TARGET
                else -> FeedbackKind.NOT_FOUND
            }

        internal fun shouldBlockApprovalWhileLocked(action: String, isKeyguardLocked: Boolean): Boolean =
            action == ACTION_APPROVE && isKeyguardLocked

        internal fun handleEmergencyStop(
            triggerKillSwitch: () -> Unit,
            abortActiveRuns: (reason: String) -> List<String>,
            publish: (event: String, payload: String) -> Unit,
            nowMs: Long = System.currentTimeMillis(),
        ): List<String> {
            val abortedRuns = abortActiveRuns("Emergency stop activated from notification.")
            triggerKillSwitch()
            val payload = buildJsonObject {
                put("ok", true)
                put("action", "emergency_stop")
                put("disarmed", true)
                put("source", "notification_kill_switch")
                put("abortedRuns", buildJsonArray { abortedRuns.forEach(::add) })
                put("timestampMs", nowMs)
            }.toString()
            publish("shizuku.emergency_stopped", payload)
            return abortedRuns
        }

        internal fun handleInlineDecision(
            action: String,
            approvalId: String,
            notifId: Int,
            keyguardLocked: Boolean,
            resolve: (
                approvalId: String,
                approved: Boolean,
                allowInSession: Boolean,
                reason: String?,
                sessionId: String?,
                runId: String?,
            ) -> AndroidRunRegistry.ResolveApprovalResult,
            publish: (event: String, payload: String) -> Unit,
            cancelNotification: (notifId: Int) -> Unit,
            postFeedback: (InlineFeedback) -> Unit = {},
            sessionId: String? = null,
            runId: String? = null,
            nowMs: Long = System.currentTimeMillis(),
            recentResolutions: RecentInlineResolutionTracker = defaultRecentInlineResolutions,
        ): Boolean {
            if (action != ACTION_APPROVE && action != ACTION_DENY) return false
            val cleanApprovalId = approvalId.trim()
            if (cleanApprovalId.isEmpty()) return false
            val cleanSessionId = sessionId?.trim()?.takeIf { it.isNotEmpty() }
            val cleanRunId = runId?.trim()?.takeIf { it.isNotEmpty() }

            if (shouldBlockApprovalWhileLocked(action, keyguardLocked)) {
                val blockedPayload = buildJsonObject {
                    put("approvalId", cleanApprovalId)
                    cleanSessionId?.let { put("sessionId", it) }
                    cleanRunId?.let { put("runId", it) }
                    put("approved", false)
                    put("decision", "blocked_locked")
                    put("code", FeedbackKind.LOCKSCREEN_UNLOCK_REQUIRED.code)
                    put("source", "notification_inline_action")
                    put("timestampMs", nowMs)
                }.toString()
                publish("approval.blocked", blockedPayload)
                postFeedback(
                    InlineFeedback(
                        kind = FeedbackKind.LOCKSCREEN_UNLOCK_REQUIRED,
                        notifId = notifId,
                        approvalId = cleanApprovalId,
                        sessionId = cleanSessionId,
                        runId = cleanRunId,
                    ),
                )
                return false
            }

            val approved = action == ACTION_APPROVE
            val result = resolve(
                cleanApprovalId,
                approved,
                false,
                if (approved) null else "用户在通知栏拒绝了该高危操作。",
                cleanSessionId,
                cleanRunId,
            )

            if (result.found) {
                val resolvedApprovalId = result.approvalId?.trim()?.takeIf { it.isNotEmpty() } ?: cleanApprovalId
                val resolvedSessionId = result.sessionId?.trim()?.takeIf { it.isNotEmpty() } ?: cleanSessionId
                val resolvedRunId = result.runId?.trim()?.takeIf { it.isNotEmpty() } ?: cleanRunId
                recentResolutions.record(
                    resolvedApprovalId = resolvedApprovalId,
                    requestedApprovalId = cleanApprovalId,
                    sessionId = resolvedSessionId,
                    runId = resolvedRunId,
                    nowMs = nowMs,
                )
                val payload = buildJsonObject {
                    put("approvalId", resolvedApprovalId)
                    resolvedSessionId?.let { put("sessionId", it) }
                    resolvedRunId?.let { put("runId", it) }
                    put("approved", approved)
                    put("resumed", true)
                    put("decision", if (approved) "approved" else "denied")
                    put("source", "notification_inline_action")
                    put("timestampMs", nowMs)
                }.toString()
                publish("approval.resolved", payload)
                cancelNotification(notifId)
                return true
            }

            if (result.conflict == null && recentResolutions.wasRecentlyResolved(
                    approvalId = cleanApprovalId,
                    sessionId = cleanSessionId,
                    runId = cleanRunId,
                    nowMs = nowMs,
                )
            ) {
                cancelNotification(notifId)
                return true
            }

            val failureKind = classifyFailure(result)
            val failedPayload = buildJsonObject {
                put("approvalId", cleanApprovalId)
                cleanSessionId?.let { put("sessionId", it) }
                cleanRunId?.let { put("runId", it) }
                put("approved", false)
                put("resumed", false)
                put("decision", "failed")
                put("requestedDecision", if (approved) "approved" else "denied")
                put("code", failureKind.code)
                result.conflict?.let { put("conflict", it) }
                put("source", "notification_inline_action")
                put("timestampMs", nowMs)
            }.toString()
            publish("approval.failed", failedPayload)
            postFeedback(
                InlineFeedback(
                    kind = failureKind,
                    notifId = notifId,
                    approvalId = cleanApprovalId,
                    sessionId = cleanSessionId,
                    runId = cleanRunId,
                ),
            )
            return false
        }
    }
}
