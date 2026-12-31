package dev.tanner.osmat.push

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Bundle
import androidx.core.app.NotificationCompat
import dev.tanner.osmat.MainActivity
import dev.tanner.osmat.R
import dev.tanner.osmat.keepalive.OsmatKeepAliveService
import dev.tanner.osmat.keepalive.OsmatNotificationHelper
import dev.tanner.osmat.keepalive.OsmatWorkOverlayManager
import dev.tanner.osmat.keepalive.isRunnerlessAgentHubSessionKey
import dev.tanner.osmat.keepalive.matchesAgentHubSessionKey

/**
 * Unified FCM data-only payload dispatcher supporting both Osmat native Hub pushes
 * (`title`, `body`, `sessionId`) and AgentHub Gateway v2.8.65+ Remote FCM pushes
 * (`type`: `approval` / `cancel_approval` / `question` / `cancel_question` / `reply` /
 * `desktop_idle` / `error` / `test`, `hub_session_id`, `runner_id`, `approval_id`,
 * `question_id`, `event_id`).
 *
 * - Provides deterministic notification IDs so `cancel_approval` and `cancel_question`
 *   immediately clear stale heads-up alerts without leaving orphan notifications.
 * - Maintains a bounded `event_id` deduplication cache (128 entries, 5 min TTL).
 *
 * Author: Tanner
 */
internal object AgentHubFcmPayloadHandler {

    private const val DEDUP_MAX_ENTRIES = 128
    private const val MAX_TRACKED_AGENTHUB_NOTIFS = 128
    private const val DEDUP_TTL_MS = 5 * 60_000L
    internal const val COMPLETION_CLOCK_SKEW_MS = 5_000L
    internal const val NOTIF_ID_BASE = 200_000
    internal const val NOTIF_ID_RANGE = 100_000
    internal const val FCM_TAP_PI_BASE = 1_200_000
    private const val EXTRA_AGENTHUB_INTERVENTION = "osmat_agenthub_intervention"
    internal const val EXTRA_AGENTHUB_APPROVAL_ID = "osmat_agenthub_approval_id"
    internal const val EXTRA_AGENTHUB_QUESTION_ID = "osmat_agenthub_question_id"
    internal const val EXTRA_AGENTHUB_TURN_ID = "osmat_agenthub_turn_id"

    sealed class ParsedAction {
        data class Post(
            val notifId: Int,
            val title: String,
            val body: String,
            val sessionKey: String?,
            val eventId: String?,
            val category: String,
            val kind: String? = null,
            val targetId: String? = null,
        ) : ParsedAction()

        data class Cancel(
            val notifId: Int,
            val kind: String,
            val targetId: String,
            val sessionKey: String? = null,
        ) : ParsedAction()

        data object Ignore : ParsedAction()
    }

    internal data class ActiveNotificationEntry(
        val id: Int,
        val tag: String?,
        val sessionId: String?,
        val isIntervention: Boolean,
        val questionId: String? = null,
        val turnId: String? = null,
        val approvalId: String? = null,
    )

    private val seenEventIds = LinkedHashMap<String, Long>(DEDUP_MAX_ENTRIES + 1, 0.75f, true)
    private val activeInterventionNotifIds = LinkedHashSet<Int>()
    private val activeAgentHubNotifIds = LinkedHashSet<Int>()

    internal fun shouldCancelAgentHubAccountNotification(
        notificationId: Int,
        notificationSessionId: String?,
        isAgentHubIntervention: Boolean,
    ): Boolean {
        if (notificationId == OsmatKeepAliveService.NOTIFICATION_ID) return false
        if (isAgentHubIntervention) return true
        return notificationSessionId?.trim()?.startsWith("ah:") == true
    }

    @Synchronized
    fun clearDedupCache() {
        seenEventIds.clear()
    }

    @Synchronized
    fun clearDedupCacheForTest() {
        clearDedupCache()
        activeInterventionNotifIds.clear()
        activeAgentHubNotifIds.clear()
    }

    @Synchronized
    internal fun trackActiveInterventionNotification(notifId: Int) {
        activeInterventionNotifIds.add(notifId)
    }

    @Synchronized
    internal fun untrackActiveInterventionNotification(notifId: Int) {
        activeInterventionNotifIds.remove(notifId)
    }

    @Synchronized
    internal fun isActiveInterventionNotification(notifId: Int): Boolean =
        notifId in activeInterventionNotifIds

    @Synchronized
    internal fun trackActiveAgentHubNotification(notifId: Int) {
        if (notifId == OsmatKeepAliveService.NOTIFICATION_ID) return
        activeAgentHubNotifIds.remove(notifId)
        activeAgentHubNotifIds.add(notifId)
        while (activeAgentHubNotifIds.size > MAX_TRACKED_AGENTHUB_NOTIFS) {
            val oldest = activeAgentHubNotifIds.firstOrNull() ?: break
            activeAgentHubNotifIds.remove(oldest)
        }
    }

    @Synchronized
    internal fun untrackActiveAgentHubNotification(notifId: Int) {
        activeAgentHubNotifIds.remove(notifId)
    }

    @Synchronized
    internal fun cancelActiveInterventionNotifications(cancel: (Int) -> Unit): Int {
        val ids = activeInterventionNotifIds.toList()
        activeInterventionNotifIds.clear()
        ids.forEach(cancel)
        return ids.size
    }

    fun cancelActiveInterventionNotifications(context: Context?) {
        val trackedIds = synchronized(this) {
            activeInterventionNotifIds.toList().also { activeInterventionNotifIds.clear() }
        }
        val nm = context?.let {
            runCatching { it.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager }.getOrNull()
        } ?: return
        for (id in trackedIds) {
            runCatching { nm.cancel(id) }
        }
        runCatching {
            nm.activeNotifications?.forEach { sbn ->
                if (sbn.notification?.extras?.getBoolean(EXTRA_AGENTHUB_INTERVENTION, false) == true) {
                    nm.cancel(sbn.tag, sbn.id)
                }
            }
        }
    }

    internal fun cancelActiveAgentHubNotifications(
        cancelById: (Int) -> Unit,
        cancelByTagAndId: (String?, Int) -> Unit = { _, id -> cancelById(id) },
        activeNotifications: () -> Iterable<ActiveNotificationEntry> = { emptyList() },
    ): Int {
        val trackedIds = synchronized(this) {
            val ids = LinkedHashSet<Int>(activeInterventionNotifIds.size + activeAgentHubNotifIds.size)
            ids.addAll(activeInterventionNotifIds)
            ids.addAll(activeAgentHubNotifIds)
            activeInterventionNotifIds.clear()
            activeAgentHubNotifIds.clear()
            ids
        }
        val canceledIds = HashSet<Int>(trackedIds.size)
        for (id in trackedIds) {
            if (id != OsmatKeepAliveService.NOTIFICATION_ID) {
                cancelById(id)
                canceledIds.add(id)
            }
        }
        var canceledCount = canceledIds.size
        for (entry in activeNotifications()) {
            if (shouldCancelAgentHubAccountNotification(entry.id, entry.sessionId, entry.isIntervention)) {
                cancelByTagAndId(entry.tag, entry.id)
                if (canceledIds.add(entry.id)) canceledCount++
            }
        }
        return canceledCount
    }

    internal fun queryActiveNotifications(context: Context?): List<ActiveNotificationEntry> {
        val nm = context?.let {
            runCatching { it.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager }.getOrNull()
        } ?: return emptyList()
        return runCatching {
            nm.activeNotifications?.map { sbn ->
                val extras = sbn.notification?.extras
                ActiveNotificationEntry(
                    id = sbn.id,
                    tag = sbn.tag,
                    sessionId = extras?.getString(OsmatNotificationHelper.EXTRA_SESSION_ID),
                    isIntervention = extras?.getBoolean(EXTRA_AGENTHUB_INTERVENTION, false) == true,
                    questionId = extras?.getString(EXTRA_AGENTHUB_QUESTION_ID),
                    turnId = extras?.getString(EXTRA_AGENTHUB_TURN_ID),
                    approvalId = extras?.getString(EXTRA_AGENTHUB_APPROVAL_ID),
                )
            }.orEmpty()
        }.getOrDefault(emptyList())
    }

    fun cancelActiveAgentHubNotifications(context: Context?) {
        val nm = context?.let {
            runCatching { it.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager }.getOrNull()
        }
        if (nm == null) {
            cancelActiveAgentHubNotifications(cancelById = {})
            return
        }
        cancelActiveAgentHubNotifications(
            cancelById = { id -> runCatching { nm.cancel(id) } },
            cancelByTagAndId = { tag, id -> runCatching { nm.cancel(tag, id) } },
            activeNotifications = { queryActiveNotifications(context) },
        )
    }

    fun resetForAccountSwitch(context: Context?) {
        clearDedupCache()
        cancelActiveAgentHubNotifications(context)
    }

    private fun pruneExpiredLocked(nowMs: Long) {
        val iter = seenEventIds.entries.iterator()
        while (iter.hasNext()) {
            val entry = iter.next()
            if (nowMs - entry.value > DEDUP_TTL_MS) iter.remove()
        }
    }

    private fun recordSeenLocked(key: String, nowMs: Long) {
        seenEventIds.remove(key)
        seenEventIds[key] = nowMs
        while (seenEventIds.size > DEDUP_MAX_ENTRIES) {
            val firstKey = seenEventIds.entries.firstOrNull()?.key ?: break
            seenEventIds.remove(firstKey)
        }
    }

    @Synchronized
    fun recordCancelTombstone(
        kind: String,
        targetId: String,
        nowMs: Long = System.currentTimeMillis(),
        sessionKey: String? = null,
        turnId: String? = null,
    ) {
        val key = ApprovalNotificationReconciler.cancelTombstoneKey(kind, targetId, sessionKey, turnId) ?: return
        pruneExpiredLocked(nowMs)
        recordSeenLocked(key, nowMs)
    }

    @Synchronized
    fun isCanceledTombstone(
        kind: String?,
        targetId: String?,
        nowMs: Long = System.currentTimeMillis(),
        sessionKey: String? = null,
        turnId: String? = null,
    ): Boolean {
        val cleanKind = kind?.trim()?.lowercase().orEmpty()
        val cleanTarget = targetId?.trim().orEmpty()
        if (cleanKind.isEmpty() || cleanTarget.isEmpty()) return false
        pruneExpiredLocked(nowMs)
        if (cleanKind == "question" || cleanKind == "approval") {
            val cleanSession = sessionKey?.trim().orEmpty()
            val cleanTurn = turnId?.trim().orEmpty()
            return seenEventIds.entries.any { (entryKey, ts) ->
                nowMs - ts <= DEDUP_TTL_MS &&
                    ApprovalNotificationReconciler.matchesScopedTombstoneEntry(
                        entryKey, cleanKind, cleanTarget, cleanSession, cleanTurn,
                    )
            }
        }
        val key = ApprovalNotificationReconciler.cancelTombstoneKey(cleanKind, cleanTarget) ?: return false
        val ts = seenEventIds[key] ?: return false
        return nowMs - ts <= DEDUP_TTL_MS
    }

    @Synchronized
    fun shouldDropDuplicate(eventId: String?, nowMs: Long = System.currentTimeMillis()): Boolean {
        val clean = eventId?.trim().orEmpty()
        if (clean.isEmpty()) return false
        pruneExpiredLocked(nowMs)
        val prev = seenEventIds[clean]
        if (prev != null && nowMs - prev <= DEDUP_TTL_MS) {
            return true
        }
        recordSeenLocked(clean, nowMs)
        return false
    }

    @Synchronized
    fun duplicateApproval(
        approvalId: String?,
        nowMs: Long = System.currentTimeMillis(),
        sessionKey: String? = null,
        turnId: String? = null,
    ): Boolean {
        val clean = approvalId?.trim().orEmpty()
        if (clean.isEmpty()) return false
        val cleanSession = sessionKey?.trim().orEmpty()
        val cleanTurn = turnId?.trim().orEmpty()
        pruneExpiredLocked(nowMs)
        val seen = seenEventIds.entries.any { (entryKey, ts) ->
            nowMs - ts <= DEDUP_TTL_MS &&
                ApprovalNotificationReconciler.matchesApprovalDedupEntry(entryKey, clean, cleanSession, cleanTurn)
        }
        if (seen) return true
        recordSeenLocked(ApprovalNotificationReconciler.approvalDedupKey(clean, cleanSession, cleanTurn), nowMs)
        return false
    }

    @Synchronized
    fun clearApprovalDedup(
        approvalId: String?,
        sessionKey: String? = null,
        turnId: String? = null,
    ) {
        val clean = approvalId?.trim().orEmpty()
        if (clean.isEmpty()) return
        seenEventIds.remove(
            ApprovalNotificationReconciler.approvalDedupKey(clean, sessionKey?.trim().orEmpty(), turnId?.trim().orEmpty()),
        )
    }

    private fun questionDedupKey(questionId: String, sessionKey: String, turnId: String): String =
        "question\u0000$sessionKey\u0000$turnId\u0000$questionId"

    private fun matchesQuestionDedupEntry(
        entryKey: String,
        questionId: String,
        sessionKey: String,
        turnId: String,
    ): Boolean {
        if (!entryKey.startsWith("question\u0000")) return false
        val parts = entryKey.split('\u0000')
        if (parts.size != 4 || parts[3] != questionId) return false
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

    @Synchronized
    fun duplicateQuestion(
        questionId: String?,
        nowMs: Long = System.currentTimeMillis(),
        sessionKey: String? = null,
        turnId: String? = null,
    ): Boolean {
        val clean = questionId?.trim().orEmpty()
        if (clean.isEmpty()) return false
        val cleanSession = sessionKey?.trim().orEmpty()
        val cleanTurn = turnId?.trim().orEmpty()
        pruneExpiredLocked(nowMs)
        val seen = seenEventIds.entries.any { (entryKey, ts) ->
            nowMs - ts <= DEDUP_TTL_MS &&
                matchesQuestionDedupEntry(entryKey, clean, cleanSession, cleanTurn)
        }
        if (seen) return true
        recordSeenLocked(questionDedupKey(clean, cleanSession, cleanTurn), nowMs)
        return false
    }

    @Synchronized
    fun clearQuestionDedup(
        questionId: String?,
        sessionKey: String? = null,
        turnId: String? = null,
    ) {
        val clean = questionId?.trim().orEmpty()
        if (clean.isEmpty()) return
        seenEventIds.remove(questionDedupKey(clean, sessionKey?.trim().orEmpty(), turnId?.trim().orEmpty()))
    }

    private fun matchesTurnDedupEntry(entryKey: String, sessionKey: String, turnId: String): Boolean {
        if (!entryKey.startsWith("turn:")) return false
        val suffix = ":$turnId"
        if (entryKey.length <= "turn:".length + suffix.length || !entryKey.endsWith(suffix)) return false
        val recordedSessionKey = entryKey.substring("turn:".length, entryKey.length - suffix.length)
        return matchesAgentHubSessionKey(recordedSessionKey, sessionKey)
    }

    @Synchronized
    fun duplicateCompletion(key: String, turnId: String, sentAtMs: Long? = null, nowMs: Long = System.currentTimeMillis()): Boolean {
        pruneExpiredLocked(nowMs)
        val cleanKey = key.trim()
        val cleanTurnId = turnId.trim()
        val observedKey = "observed:$cleanKey"
        val blankKey = "blank:$cleanKey"
        if (cleanTurnId.isBlank()) {
            val duplicate = seenEventIds.entries.any { (entryKey, observed) ->
                entryKey.startsWith("observed:") &&
                    nowMs - observed <= DEDUP_TTL_MS &&
                    matchesAgentHubSessionKey(entryKey.removePrefix("observed:"), cleanKey) &&
                    if (sentAtMs != null && sentAtMs > 0L) {
                        sentAtMs <= observed + COMPLETION_CLOCK_SKEW_MS && nowMs - sentAtMs <= DEDUP_TTL_MS
                    } else {
                        nowMs >= observed && nowMs - observed <= COMPLETION_CLOCK_SKEW_MS
                    }
            }
            if (duplicate) return true
            recordSeenLocked(observedKey, nowMs)
            recordSeenLocked(blankKey, nowMs)
            return false
        }
        val turnKey = "turn:$cleanKey:$cleanTurnId"
        val seenTurn = seenEventIds.entries.any { (entryKey, ts) ->
            nowMs - ts <= DEDUP_TTL_MS && matchesTurnDedupEntry(entryKey, cleanKey, cleanTurnId)
        }
        if (seenTurn) return true
        val matchedBlankKey = seenEventIds.entries.lastOrNull { (entryKey, blankObserved) ->
            entryKey.startsWith("blank:") &&
                matchesAgentHubSessionKey(entryKey.removePrefix("blank:"), cleanKey) &&
                nowMs >= blankObserved &&
                nowMs - blankObserved <= COMPLETION_CLOCK_SKEW_MS
        }?.key
        if (matchedBlankKey != null) {
            recordSeenLocked(turnKey, nowMs)
            seenEventIds.remove(matchedBlankKey)
            return true
        }
        seenEventIds.remove(blankKey)
        recordSeenLocked(turnKey, nowMs)
        recordSeenLocked(observedKey, nowMs)
        return false
    }

    fun notificationIdForKey(key: String): Int {
        val positive = key.hashCode() and 0x7FFF_FFFF
        return NOTIF_ID_BASE + (positive % NOTIF_ID_RANGE)
    }

    fun tapRequestCodeForNotifId(notifId: Int): Int {
        val slot = (notifId - NOTIF_ID_BASE).mod(NOTIF_ID_RANGE)
        return FCM_TAP_PI_BASE + slot
    }

    fun approvalNotificationId(approvalId: String, sessionKey: String? = null, turnId: String? = null): Int =
        notificationIdForKey(ApprovalNotificationReconciler.approvalNotificationKey(approvalId, sessionKey, turnId))

    fun questionNotificationId(questionId: String, sessionKey: String? = null, turnId: String? = null): Int {
        val cleanId = questionId.trim()
        val cleanSession = sessionKey?.trim().orEmpty()
        val cleanTurn = turnId?.trim().orEmpty()
        return if (cleanSession.isEmpty() && cleanTurn.isEmpty()) {
            notificationIdForKey("ah:question:$cleanId")
        } else {
            notificationIdForKey("ah:question:$cleanSession:$cleanTurn:$cleanId")
        }
    }

    private fun readApprovalId(data: Map<String, String>): String =
        data["approval_id"]?.trim()?.takeIf { it.isNotEmpty() }
            ?: data["approvalId"]?.trim().orEmpty()

    internal fun readTurnId(data: Map<String, String>): String =
        data["turn_id"]?.trim()?.takeIf { it.isNotEmpty() }
            ?: data["runId"]?.trim().orEmpty()

    fun parsePayload(
        data: Map<String, String>,
        fallbackTitle: String? = null,
        fallbackBody: String? = null,
    ): ParsedAction {
        val type = data["type"]?.trim()?.lowercase().orEmpty()
        val eventId = data["event_id"]?.trim()?.takeIf { it.isNotEmpty() }

        val runnerId = data["runner_id"]?.trim().orEmpty()
        val hubSessionId = data["hub_session_id"]?.trim().orEmpty()
        val nativeSessionId = data["sessionId"]?.trim().orEmpty()
        val sessionKey = when {
            runnerId.isNotEmpty() && hubSessionId.isNotEmpty() -> "ah:$runnerId::$hubSessionId"
            hubSessionId.isNotEmpty() -> "ah::$hubSessionId"
            nativeSessionId.isNotEmpty() -> nativeSessionId
            else -> null
        }
        val turnId = readTurnId(data)

        if (type == "cancel_approval") {
            val approvalId = readApprovalId(data)
            return if (approvalId.isNotEmpty()) {
                ParsedAction.Cancel(
                    notifId = approvalNotificationId(approvalId, sessionKey, turnId),
                    kind = "approval",
                    targetId = approvalId,
                    sessionKey = sessionKey,
                )
            } else {
                ParsedAction.Ignore
            }
        }
        if (type == "cancel_question") {
            val questionId = data["question_id"]?.trim().orEmpty()
            return if (questionId.isNotEmpty()) {
                ParsedAction.Cancel(
                    notifId = questionNotificationId(questionId, sessionKey, turnId),
                    kind = "question",
                    targetId = questionId,
                    sessionKey = sessionKey,
                )
            } else {
                ParsedAction.Ignore
            }
        }

        val approvalId = readApprovalId(data)
        val questionId = data["question_id"]?.trim().orEmpty()

        val title = data["title"]?.trim()?.takeIf { it.isNotEmpty() }
            ?: fallbackTitle?.trim()?.takeIf { it.isNotEmpty() }
            ?: when (type) {
                "approval" -> "AgentHub 等待审批放行"
                "question" -> "AgentHub 等待你的回答"
                "reply" -> "AgentHub 回合已完成"
                "desktop_idle" -> "电脑端会话已空闲"
                "error" -> "AgentHub 运行异常"
                "test" -> "AgentHub 系统推送已就绪"
                else -> "Osmat"
            }
        val body = data["body"]?.trim()?.takeIf { it.isNotEmpty() }
            ?: fallbackBody?.trim()?.takeIf { it.isNotEmpty() }
            ?: return ParsedAction.Ignore

        val notifId = when {
            type == "approval" && approvalId.isNotEmpty() -> approvalNotificationId(approvalId, sessionKey, turnId)
            type == "question" && questionId.isNotEmpty() -> questionNotificationId(questionId, sessionKey, turnId)
            !eventId.isNullOrEmpty() -> notificationIdForKey("evt:$eventId")
            !sessionKey.isNullOrEmpty() -> notificationIdForKey("sess:$sessionKey:$type")
            else -> notificationIdForKey("msg:$title:$body")
        }
        val kind = when {
            type == "approval" && approvalId.isNotEmpty() -> "approval"
            type == "question" && questionId.isNotEmpty() -> "question"
            else -> null
        }
        val targetId = when (kind) {
            "approval" -> approvalId
            "question" -> questionId
            else -> null
        }

        val category = NotificationCompat.CATEGORY_MESSAGE

        return ParsedAction.Post(
            notifId = notifId,
            title = title,
            body = body,
            sessionKey = sessionKey,
            eventId = eventId,
            category = category,
            kind = kind,
            targetId = targetId,
        )
    }

    private fun cancelSystemNotification(context: Context, notifId: Int): Boolean = runCatching {
        val nm = OsmatNotificationHelper.ensureAlertChannel(context)
        nm?.cancel(notifId)
        nm != null
    }.getOrDefault(false)

    fun handleIncoming(
        context: Context,
        data: Map<String, String>,
        fallbackTitle: String? = null,
        fallbackBody: String? = null,
        sentAtMs: Long = 0L,
        onRemotePushFinished: (String, String, Long) -> Unit = OsmatWorkOverlayManager::onRemotePushFinished,
        deliverNotification: ((Context, Int, String, String, String?, String, Boolean) -> Boolean)? = null,
        onRemoteApprovalCancelled: (String, String?, String) -> Unit = OsmatWorkOverlayManager::onRemoteApprovalCancelled,
        onRemoteQuestionCancelled: (String, String?, String) -> Unit = OsmatWorkOverlayManager::onRemoteQuestionCancelled,
        playAlertSound: (Context) -> Boolean = OsmatNotificationHelper::playAlertSound,
        cancelNotification: (Context, Int) -> Boolean = ::cancelSystemNotification,
        activeNotifications: () -> Iterable<ActiveNotificationEntry> = { queryActiveNotifications(context) },
        onAmbiguousApprovalCancel: (Context, String, List<ActiveNotificationEntry>) -> Unit = { ctx, targetId, entries ->
            ApprovalNotificationReconciler.reconcileAsync(ctx, targetId, entries, cancelNotification, onRemoteApprovalCancelled)
        },
        onAmbiguousQuestionCancel: (Context, String, List<ActiveNotificationEntry>) -> Unit = { ctx, targetId, entries ->
            QuestionNotificationReconciler.reconcileAsync(ctx, targetId, entries, cancelNotification, onRemoteQuestionCancelled)
        },
    ): Boolean {
        val type = data["type"]?.trim()?.lowercase()
        val completion = type == "reply" || type == "desktop_idle" || type == "error"
        val body = fallbackBody?.takeIf { it.isNotBlank() } ?: when (type) {
            "reply", "desktop_idle" -> context.getString(R.string.work_done)
            "error" -> context.getString(R.string.work_failed)
            else -> null
        }
        val action = parsePayload(data, fallbackTitle, body)
        val turnId = readTurnId(data)
        return when (action) {
            ParsedAction.Ignore -> false
            is ParsedAction.Cancel -> {
                val cancelIds = linkedSetOf(action.notifId)
                var tombstoneSessionKey = action.sessionKey
                var tombstoneTurnId = turnId
                var ambiguousApprovalEntries: List<ActiveNotificationEntry> = emptyList()
                var ambiguousQuestionEntries: List<ActiveNotificationEntry> = emptyList()
                if (action.kind == "approval") {
                    val plan = ApprovalNotificationReconciler.planApprovalCancel(
                        action.targetId, action.notifId, action.sessionKey, turnId, activeNotifications(),
                    )
                    cancelIds.addAll(plan.cancelIds)
                    tombstoneSessionKey = plan.tombstoneSessionKey
                    tombstoneTurnId = plan.tombstoneTurnId
                    ambiguousApprovalEntries = plan.ambiguousEntries
                } else if (action.kind == "question") {
                    val resolution = QuestionNotificationReconciler.resolveCancelTargets(
                        questionId = action.targetId,
                        sessionKey = action.sessionKey,
                        turnId = turnId,
                        activeEntries = activeNotifications(),
                    )
                    cancelIds.addAll(resolution.cancelIds)
                    if (!action.sessionKey.isNullOrBlank() && turnId.isNotEmpty()) {
                        cancelIds.add(questionNotificationId(action.targetId, action.sessionKey))
                    }
                    cancelIds.add(questionNotificationId(action.targetId))
                    if (resolution.ambiguousEntries.isNotEmpty()) {
                        ambiguousQuestionEntries = resolution.ambiguousEntries
                    } else {
                        if ((tombstoneSessionKey.isNullOrBlank() || isRunnerlessAgentHubSessionKey(tombstoneSessionKey)) && !resolution.matchedSessionKey.isNullOrBlank()) {
                            tombstoneSessionKey = resolution.matchedSessionKey
                        }
                        if (tombstoneTurnId.isEmpty() && !resolution.matchedTurnId.isNullOrBlank()) {
                            tombstoneTurnId = resolution.matchedTurnId
                        }
                    }
                }
                if (ambiguousApprovalEntries.isEmpty() && ambiguousQuestionEntries.isEmpty()) {
                    recordCancelTombstone(action.kind, action.targetId, sessionKey = tombstoneSessionKey, turnId = tombstoneTurnId)
                    when (action.kind) {
                        "approval" -> onRemoteApprovalCancelled(action.targetId, tombstoneSessionKey, tombstoneTurnId)
                        "question" -> onRemoteQuestionCancelled(action.targetId, tombstoneSessionKey, tombstoneTurnId)
                    }
                } else {
                    ambiguousApprovalEntries.forEach { cancelIds.remove(it.id) }
                    ambiguousQuestionEntries.forEach { cancelIds.remove(it.id) }
                }
                cancelIds.forEach { id ->
                    untrackActiveInterventionNotification(id)
                    untrackActiveAgentHubNotification(id)
                }
                var canceled = false
                cancelIds.forEach { id ->
                    if (cancelNotification(context, id)) canceled = true
                }
                if (ambiguousApprovalEntries.isNotEmpty()) {
                    onAmbiguousApprovalCancel(context, action.targetId, ambiguousApprovalEntries)
                }
                if (ambiguousQuestionEntries.isNotEmpty()) {
                    onAmbiguousQuestionCancel(context, action.targetId, ambiguousQuestionEntries)
                }
                canceled
            }
            is ParsedAction.Post -> {
                if (isCanceledTombstone(action.kind, action.targetId, sessionKey = action.sessionKey, turnId = turnId)) return false
                val allowed = when (type) {
                    "reply", "desktop_idle", "error" -> OsmatNotificationHelper.shouldNotifyTask(context, error = type == "error")
                    "approval", "question" -> OsmatNotificationHelper.shouldNotifyTask(context, approval = true)
                    else -> (type == "test" || (if (action.sessionKey != null) !OsmatNotificationHelper.isSessionInForeground(action.sessionKey) else !OsmatNotificationHelper.isForegroundVisible)) &&
                        OsmatNotificationHelper.isAlertsEnabled(context) && OsmatNotificationHelper.isNotificationPermissionGranted(context)
                }
                if (completion) {
                    if (shouldDropDuplicate(action.eventId)) return false
                    if (action.sessionKey != null && duplicateCompletion(action.sessionKey, turnId, sentAtMs)) return false
                    if (action.sessionKey != null) {
                        onRemotePushFinished(action.sessionKey, turnId, sentAtMs)
                        AgentHubFcmCompletionCleanup.cancelActiveInterventions(
                            context, action.sessionKey, turnId, activeNotifications, cancelNotification,
                        )
                    }
                    if (!allowed) return false
                } else {
                    if (!allowed) return false
                    // Hub question event IDs omit the session and turn. Use duplicateQuestion below.
                    if (action.kind != "question" && shouldDropDuplicate(action.eventId)) return false
                }
                val isApproval = action.kind == "approval" && !action.targetId.isNullOrBlank()
                val isQuestion = action.kind == "question" && !action.targetId.isNullOrBlank()
                if (isApproval && duplicateApproval(action.targetId, sessionKey = action.sessionKey, turnId = turnId)) return false
                if (isQuestion && duplicateQuestion(action.targetId, sessionKey = action.sessionKey, turnId = turnId)) return false
                val delivered = if (type != "test" && OsmatNotificationHelper.isSessionInForeground(action.sessionKey)) {
                    playAlertSound(context)
                    true
                } else if (deliverNotification != null) {
                    deliverNotification(
                        context,
                        action.notifId,
                        action.title,
                        action.body,
                        action.sessionKey,
                        action.category,
                        type == "approval" || type == "question",
                    )
                } else {
                    postNotification(
                        context = context,
                        notifId = action.notifId,
                        title = action.title,
                        body = action.body,
                        sessionKey = action.sessionKey,
                        category = action.category,
                        isIntervention = type == "approval" || type == "question",
                        approvalId = if (isApproval) action.targetId else null,
                        questionId = if (isQuestion) action.targetId else null,
                        turnId = if (isApproval || isQuestion) turnId else null,
                    )
                }
                if (!delivered) {
                    if (isApproval) clearApprovalDedup(action.targetId, sessionKey = action.sessionKey, turnId = turnId)
                    if (isQuestion) clearQuestionDedup(action.targetId, sessionKey = action.sessionKey, turnId = turnId)
                }
                delivered
            }
        }
    }

    internal fun postNotification(
        context: Context,
        notifId: Int,
        title: String,
        body: String,
        sessionKey: String?,
        category: String = NotificationCompat.CATEGORY_MESSAGE,
        isIntervention: Boolean = false,
        approvalId: String? = null,
        questionId: String? = null,
        turnId: String? = null,
    ): Boolean = runCatching {
        val nm = OsmatNotificationHelper.ensureAlertChannel(context) ?: return false
        val tapIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            if (!sessionKey.isNullOrBlank()) {
                putExtra(OsmatNotificationHelper.EXTRA_SESSION_ID, sessionKey)
            }
        }
        val pending = PendingIntent.getActivity(
            context,
            tapRequestCodeForNotifId(notifId),
            tapIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val cleanSession = sessionKey?.trim()?.takeIf { it.isNotEmpty() }
        val cleanApprovalId = approvalId?.trim()?.takeIf { it.isNotEmpty() }
        val cleanQuestionId = questionId?.trim()?.takeIf { it.isNotEmpty() }
        val cleanTurnId = turnId?.trim()?.takeIf { it.isNotEmpty() }
        val notification = OsmatNotificationHelper.applyOsmaBrand(
            context,
            NotificationCompat.Builder(context, OsmatNotificationHelper.ALERT_CHANNEL_ID),
        )
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().setBigContentTitle(title).bigText(body))
            .setCategory(category)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .setSilent(false)
            .setOnlyAlertOnce(false)
            .setWhen(System.currentTimeMillis())
            .setShowWhen(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(false)
            .setAutoCancel(true)
            .setContentIntent(pending)
            .apply {
                if (isIntervention || cleanSession != null || cleanApprovalId != null || cleanQuestionId != null || cleanTurnId != null) {
                    addExtras(Bundle().apply {
                        if (isIntervention) putBoolean(EXTRA_AGENTHUB_INTERVENTION, true)
                        if (cleanSession != null) putString(OsmatNotificationHelper.EXTRA_SESSION_ID, cleanSession)
                        if (cleanApprovalId != null) putString(EXTRA_AGENTHUB_APPROVAL_ID, cleanApprovalId)
                        if (cleanQuestionId != null) putString(EXTRA_AGENTHUB_QUESTION_ID, cleanQuestionId)
                        if (cleanTurnId != null) putString(EXTRA_AGENTHUB_TURN_ID, cleanTurnId)
                    })
                }
            }
            .build()
        if (isIntervention) trackActiveInterventionNotification(notifId)
        if (shouldCancelAgentHubAccountNotification(notifId, cleanSession, isIntervention)) {
            trackActiveAgentHubNotification(notifId)
        }
        nm.notify(notifId, notification)
        OsmatNotificationHelper.playFallbackSoundIfChannelMuted(context, nm)
        true
    }.getOrDefault(false)
}
