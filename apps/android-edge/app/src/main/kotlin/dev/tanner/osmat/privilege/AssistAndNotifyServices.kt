package dev.tanner.osmat.privilege

import android.app.Notification
import android.app.assist.AssistContent
import android.app.assist.AssistStructure
import android.content.Context
import android.os.Build
import android.os.Bundle
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import android.service.voice.VoiceInteractionService
import android.service.voice.VoiceInteractionSession
import android.service.voice.VoiceInteractionSessionService
import android.text.InputType
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OsmatKeepAliveService
import dev.tanner.osmat.keepalive.OsmatNotificationHelper
import dev.tanner.osmat.security.NotificationOwnerHandoff
import dev.tanner.osmat.security.SecureConfigStore
import java.util.ArrayDeque

/**
 * Tier 0 & Tier 1 zero-AccessibilityService Android privilege services:
 * - [TwinNotificationListener]: local-only privacy-stamped notification spool + `hermes-mobile` dedup handoff.
 * - [HeraldAssistService] & [OsmatAssistSessionService]: foreground `AssistStructure` reader (anti-risk safe).
 * - [OsmatQuickTileService]: Quick Settings tile reflecting & toggling `127.0.0.1` loopback FGS status.
 *
 * Author: Tanner
 */
class TwinNotificationListener : NotificationListenerService() {

    data class StampedNotificationRecord(
        val key: String,
        val packageName: String,
        val title: String,
        val text: String,
        val postedAtMs: Long,
        val localOnly: Boolean,
        val pushSuppressed: Boolean,
    ) {
        init {
            require(localOnly) { "Captured local notifications must carry immutable localOnly=true" }
        }

        fun toJsonLine(): String = buildString {
            append("{\"key\":").append(NowPlayingController.jsonQuote(key))
            append(",\"pkg\":").append(NowPlayingController.jsonQuote(packageName))
            append(",\"title\":").append(NowPlayingController.jsonQuote(title))
            append(",\"text\":").append(NowPlayingController.jsonQuote(text))
            append(",\"ts\":").append(postedAtMs)
            append(",\"local_only\":true,\"push_suppressed\":").append(pushSuppressed).append('}')
        }
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        val item = sbn ?: return
        if (item.packageName == packageName || item.isOngoing) return
        val notif = item.notification ?: return
        if ((notif.flags and Notification.FLAG_GROUP_SUMMARY) != 0) return

        val extras = notif.extras ?: Bundle.EMPTY
        val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim().orEmpty()
        val body = (extras.getCharSequence(Notification.EXTRA_BIG_TEXT)
            ?: extras.getCharSequence(Notification.EXTRA_TEXT))?.toString()?.trim().orEmpty()
        if (title.isEmpty() && body.isEmpty()) return

        val hermesInstalled = NotificationOwnerHandoff.isLegacyHermesInstalled(applicationContext)
        val handoffDone = runCatching { SecureConfigStore.getInstance(applicationContext).isHandoffCompleted() }.getOrDefault(false)
        recordRecent(
            stampLocalNotification(
                key = item.key ?: "${item.packageName}:${item.id}",
                packageName = item.packageName,
                title = title,
                text = body,
                postedAtMs = item.postTime,
                hermesInstalled = hermesInstalled,
                handoffCompleted = handoffDone,
            ),
        )
    }

    companion object {
        private const val MAX_RECENT = 64
        private val recentBuffer = ArrayDeque<StampedNotificationRecord>(MAX_RECENT)

        @JvmStatic
        fun stampLocalNotification(
            key: String,
            packageName: String,
            title: String,
            text: String,
            postedAtMs: Long,
            hermesInstalled: Boolean,
            handoffCompleted: Boolean,
        ): StampedNotificationRecord = StampedNotificationRecord(
            key = key,
            packageName = packageName,
            title = title.take(160),
            text = text.take(500),
            postedAtMs = postedAtMs,
            localOnly = true,
            pushSuppressed = NotificationOwnerHandoff.shouldSuppressDuplicatePush(hermesInstalled, handoffCompleted),
        )

        @JvmStatic
        fun recentSnapshots(): List<StampedNotificationRecord> =
            synchronized(recentBuffer) { recentBuffer.toList() }

        private fun recordRecent(entry: StampedNotificationRecord) = synchronized(recentBuffer) {
            if (recentBuffer.size >= MAX_RECENT) recentBuffer.removeFirst()
            recentBuffer.addLast(entry)
        }
    }
}

class HeraldAssistService : VoiceInteractionService() {

    data class AssistScreenSnapshot(
        val packageName: String,
        val activityName: String?,
        val visibleTexts: List<String>,
        val hasPasswordNode: Boolean,
        val capturedAtMs: Long,
    )

    override fun onReady() {
        super.onReady()
        activeInstance = this
    }

    override fun onShutdown() {
        if (activeInstance === this) activeInstance = null
        super.onShutdown()
    }

    companion object {
        @Volatile
        private var activeInstance: HeraldAssistService? = null

        @Volatile
        var latestSnapshot: AssistScreenSnapshot? = null
            internal set
    }
}

class OsmatAssistSessionService : VoiceInteractionSessionService() {
    override fun onNewSession(args: Bundle?): VoiceInteractionSession = OsmatAssistSession(this)
}

internal class OsmatAssistSession(context: android.content.Context) : VoiceInteractionSession(context) {

    @Suppress("DEPRECATION")
    override fun onHandleAssist(data: Bundle?, structure: AssistStructure?, content: AssistContent?) {
        super.onHandleAssist(data, structure, content)
        val assist = structure ?: return
        val comp = assist.activityComponent
        val texts = ArrayList<String>(64)
        var passwordDetected = false
        for (i in 0 until assist.windowNodeCount) {
            val root = assist.getWindowNodeAt(i)?.rootViewNode ?: continue
            if (walkViewNode(root, texts)) passwordDetected = true
        }
        HeraldAssistService.latestSnapshot = buildSnapshot(
            packageName = comp?.packageName,
            activityName = comp?.className,
            collectedTexts = texts,
            passwordDetected = passwordDetected,
            capturedAtMs = System.currentTimeMillis(),
        )
    }

    private fun walkViewNode(node: AssistStructure.ViewNode, outTexts: MutableList<String>): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && node.isAssistBlocked) return false
        val htmlInfo = node.htmlInfo
        val htmlTag = htmlInfo?.tag
        val htmlAttrs = if (htmlTag?.trim()?.equals("input", ignoreCase = true) == true) {
            htmlInfo.attributes?.mapNotNull { attr -> attr?.let { it.first to it.second } }
        } else {
            null
        }
        var hasPassword = collectNodeTexts(
            inputType = node.inputType,
            htmlTag = htmlTag,
            htmlAttributes = htmlAttrs,
            text = node.text,
            contentDescription = node.contentDescription,
            outTexts = outTexts,
        )
        for (idx in 0 until node.childCount) {
            val child = node.getChildAt(idx) ?: continue
            if (walkViewNode(child, outTexts)) hasPassword = true
        }
        return hasPassword
    }

    companion object {
        private const val MAX_ASSIST_NODES = 128

        internal fun isPasswordInputType(inputType: Int): Boolean {
            val cls = inputType and InputType.TYPE_MASK_CLASS
            val variation = inputType and InputType.TYPE_MASK_VARIATION
            return when (cls) {
                InputType.TYPE_CLASS_TEXT -> variation == InputType.TYPE_TEXT_VARIATION_PASSWORD ||
                    variation == InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD ||
                    variation == InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD
                InputType.TYPE_CLASS_NUMBER -> variation == InputType.TYPE_NUMBER_VARIATION_PASSWORD
                else -> false
            }
        }

        internal fun isHtmlPasswordInput(
            tag: String?,
            attributes: Iterable<Pair<String?, String?>>?,
        ): Boolean {
            if (tag?.trim()?.equals("input", ignoreCase = true) != true) return false
            val attrs = attributes ?: return false
            return attrs.any { (name, value) ->
                name?.trim()?.equals("type", ignoreCase = true) == true &&
                    value?.trim()?.equals("password", ignoreCase = true) == true
            }
        }

        internal fun collectNodeTexts(
            inputType: Int,
            htmlTag: String?,
            htmlAttributes: Iterable<Pair<String?, String?>>?,
            text: CharSequence?,
            contentDescription: CharSequence?,
            outTexts: MutableList<String>,
        ): Boolean {
            val isPassword = isPasswordInputType(inputType) || isHtmlPasswordInput(htmlTag, htmlAttributes)
            if (!isPassword && outTexts.size < MAX_ASSIST_NODES) {
                text?.toString()?.trim()?.takeIf { it.isNotEmpty() }?.let { outTexts.add(it.take(160)) }
                contentDescription?.toString()?.trim()?.takeIf { it.isNotEmpty() }?.let { outTexts.add(it.take(160)) }
            }
            return isPassword
        }

        internal fun buildSnapshot(
            packageName: String?,
            activityName: String?,
            collectedTexts: List<String>,
            passwordDetected: Boolean,
            capturedAtMs: Long,
        ): HeraldAssistService.AssistScreenSnapshot = HeraldAssistService.AssistScreenSnapshot(
            packageName = packageName.orEmpty(),
            activityName = activityName,
            visibleTexts = if (passwordDetected) emptyList() else collectedTexts,
            hasPasswordNode = passwordDetected,
            capturedAtMs = capturedAtMs,
        )
    }
}

class OsmatQuickTileService : TileService() {

    override fun onStartListening() {
        super.onStartListening()
        syncTileState()
    }

    override fun onClick() {
        super.onClick()
        toggleKeepAliveFromTile(applicationContext)
        syncTileState()
    }

    private fun syncTileState() {
        val tile = qsTile ?: return
        val snap = OsmatKeepAliveService.stateLatch.snapshot()
        val active = snap.isRunning || snap.isStarting
        tile.state = if (active) Tile.STATE_ACTIVE else Tile.STATE_INACTIVE
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            tile.subtitle = if (active) "127.0.0.1:${LoopbackControlServer.DEFAULT_PORT}" else "Stopped"
        }
        tile.updateTile()
    }

    companion object {
        internal fun toggleKeepAliveFromTile(context: Context): Boolean {
            val snap = OsmatKeepAliveService.stateLatch.snapshot()
            val targetEnabled = !(snap.isRunning || snap.isStarting)
            OsmatNotificationHelper.syncPersistentKeepAlive(context, enabled = targetEnabled)
            return targetEnabled
        }
    }
}
