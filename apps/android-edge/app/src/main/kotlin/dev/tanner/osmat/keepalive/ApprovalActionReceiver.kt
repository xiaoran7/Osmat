package dev.tanner.osmat.keepalive

import android.app.KeyguardManager
import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import dev.tanner.osmat.privilege.ShizukuBinderManager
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
            ShizukuBinderManager.triggerEmergencyKillSwitch(context)
            val payload = buildJsonObject {
                put("ok", true)
                put("action", "emergency_stop")
                put("disarmed", true)
                put("source", "notification_kill_switch")
                put("timestampMs", System.currentTimeMillis())
            }.toString()
            OsmatKeepAliveService.sharedStreamHub.publish("shizuku.emergency_stopped", payload)
            return
        }

        if (action != ACTION_APPROVE && action != ACTION_DENY) return

        val approvalId = intent.getStringExtra(EXTRA_APPROVAL_ID).orEmpty().ifEmpty { "unknown" }
        val notifId = intent.getIntExtra(EXTRA_NOTIFICATION_ID, DEFAULT_APPROVAL_NOTIF_ID)
        val keyguardLocked = runCatching {
            context.getSystemService(KeyguardManager::class.java)?.isKeyguardLocked == true
        }.getOrDefault(true)

        handleInlineDecision(
            action = action,
            approvalId = approvalId,
            notifId = notifId,
            keyguardLocked = keyguardLocked,
            resolve = { id, approved, allowInSession, reason ->
                OsmatKeepAliveService.resolveInlineApproval(
                    approvalId = id,
                    approved = approved,
                    allowInSession = allowInSession,
                    reason = reason,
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
        )
    }

    companion object {
        const val ACTION_EMERGENCY_STOP = "dev.tanner.osmat.ACTION_EMERGENCY_STOP"
        const val ACTION_APPROVE = "dev.tanner.osmat.action.APPROVAL_APPROVE"
        const val ACTION_DENY = "dev.tanner.osmat.action.APPROVAL_DENY"
        const val EXTRA_APPROVAL_ID = "approval_id"
        const val EXTRA_NOTIFICATION_ID = "notification_id"
        const val DEFAULT_APPROVAL_NOTIF_ID = OsmatKeepAliveService.INLINE_APPROVAL_NOTIF_ID_BASE

        internal fun shouldBlockApprovalWhileLocked(action: String, isKeyguardLocked: Boolean): Boolean =
            action == ACTION_APPROVE && isKeyguardLocked

        internal fun handleInlineDecision(
            action: String,
            approvalId: String,
            notifId: Int,
            keyguardLocked: Boolean,
            resolve: (approvalId: String, approved: Boolean, allowInSession: Boolean, reason: String?) -> Boolean,
            publish: (event: String, payload: String) -> Unit,
            cancelNotification: (notifId: Int) -> Unit,
            nowMs: Long = System.currentTimeMillis(),
        ): Boolean {
            if (action != ACTION_APPROVE && action != ACTION_DENY) return false

            if (shouldBlockApprovalWhileLocked(action, keyguardLocked)) {
                val blockedPayload = buildJsonObject {
                    put("approvalId", approvalId)
                    put("approved", false)
                    put("decision", "blocked_locked")
                    put("code", "USER_UNLOCK_REQUIRED")
                    put("source", "notification_inline_action")
                    put("timestampMs", nowMs)
                }.toString()
                publish("approval.blocked", blockedPayload)
                return false
            }

            val approved = action == ACTION_APPROVE
            val resumed = resolve(
                approvalId,
                approved,
                false,
                if (approved) null else "用户在通知栏拒绝了该高危操作。",
            )

            if (resumed) {
                val payload = buildJsonObject {
                    put("approvalId", approvalId)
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

            val failedPayload = buildJsonObject {
                put("approvalId", approvalId)
                put("approved", false)
                put("resumed", false)
                put("decision", "failed")
                put("requestedDecision", if (approved) "approved" else "denied")
                put("code", "APPROVAL_NOT_RESOLVED")
                put("source", "notification_inline_action")
                put("timestampMs", nowMs)
            }.toString()
            publish("approval.failed", failedPayload)
            cancelNotification(notifId)
            return false
        }
    }
}
