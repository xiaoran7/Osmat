package dev.tanner.osmat.privilege

import android.content.ComponentName
import android.content.Context
import android.media.MediaMetadata
import android.media.session.MediaController
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.provider.Settings

/**
 * Tier 0 lockscreen-safe media perception & `TransportControls` actuator.
 *
 * Author: Tanner
 *
 * Upgrades `hermes-mobile`'s read-only `NowPlayingReader` with bidirectional
 * [MediaController.TransportControls] commands (`play`, `pause`, `next`, `previous`, `seek`)
 * operating via [TwinNotificationListener] with zero screen wake, zero screenshots, and `< 50ms` latency.
 */
class NowPlayingController(private val context: Context) {

    private data class SessionRecord(
        val controller: MediaController,
        val packageName: String,
        val appLabel: String,
        val state: String,
        val title: String?,
        val artist: String?,
        val album: String?,
        val positionMs: Long?,
        val durationMs: Long?,
    ) {
        fun toJson(): String = buildString {
            append('{')
            append("\"package_name\":").append(jsonQuote(packageName))
            append(",\"app\":").append(jsonQuote(appLabel))
            append(",\"state\":").append(jsonQuote(state))
            title?.let { append(",\"title\":").append(jsonQuote(it)) }
            artist?.let { append(",\"artist\":").append(jsonQuote(it)) }
            album?.let { append(",\"album\":").append(jsonQuote(it)) }
            positionMs?.let { append(",\"position_ms\":").append(it) }
            durationMs?.let { append(",\"duration_ms\":").append(it) }
            append('}')
        }
    }

    fun snapshotJson(): String {
        val (granted, records) = queryActiveSessions()
        val primary = records.firstOrNull { it.state == "playing" } ?: records.firstOrNull()
        return buildString {
            append('{')
            append("\"notification_access_granted\":").append(granted)
            append(",\"active_count\":").append(records.size)
            append(",\"now_playing\":").append(primary?.toJson() ?: "null")
            append(",\"sessions\":[")
            records.forEachIndexed { index, item ->
                if (index > 0) append(',')
                append(item.toJson())
            }
            append("]}")
        }
    }

    fun dispatchTransportAction(action: String, seekPositionMs: Long? = null): String {
        val normalized = action.trim().lowercase()
        if (normalized !in SUPPORTED_ACTIONS) {
            return buildActionErrorJson(normalized, "UNSUPPORTED_TRANSPORT_ACTION")
        }
        if (normalized == "seek" && (seekPositionMs == null || seekPositionMs < 0)) {
            return buildActionErrorJson(normalized, "INVALID_SEEK_POSITION")
        }

        val (granted, records) = queryActiveSessions()
        if (!granted) {
            return buildActionErrorJson(normalized, "NOTIFICATION_ACCESS_REQUIRED")
        }

        val target = selectTargetSession(normalized, records)
            ?: return buildActionErrorJson(normalized, "NO_ACTIVE_MEDIA_SESSION")

        val controls: MediaController.TransportControls = target.controller.transportControls
        return try {
            when (resolveTransportAction(normalized, target.state)) {
                "play" -> controls.play()
                "pause" -> controls.pause()
                "next" -> controls.skipToNext()
                "previous" -> controls.skipToPrevious()
                "seek" -> controls.seekTo(requireNotNull(seekPositionMs))
            }
            buildString {
                append("{\"ok\":true")
                append(",\"action\":").append(jsonQuote(normalized))
                append(",\"target_package\":").append(jsonQuote(target.packageName))
                if (normalized == "seek") {
                    append(",\"seek_position_ms\":").append(seekPositionMs)
                }
                append('}')
            }
        } catch (err: RuntimeException) {
            buildActionErrorJson(normalized, err.javaClass.simpleName)
        }
    }

    private fun queryActiveSessions(): Pair<Boolean, List<SessionRecord>> {
        if (!isNotificationListenerGranted()) {
            return false to emptyList()
        }
        val manager = context.getSystemService(MediaSessionManager::class.java)
            ?: return true to emptyList()
        val component = ComponentName(context, TwinNotificationListener::class.java)
        val controllers = try {
            manager.getActiveSessions(component)
        } catch (_: SecurityException) {
            return false to emptyList()
        } catch (_: RuntimeException) {
            return true to emptyList()
        }

        val ownPackage = context.packageName
        val records = controllers
            .asSequence()
            .filter { it.packageName != ownPackage }
            .map { it.toSessionRecord() }
            .sortedBy { statePriority(it.state) }
            .toList()
        return true to records
    }

    private fun selectTargetSession(action: String, records: List<SessionRecord>): SessionRecord? =
        if (action == "play") {
            records.firstOrNull { it.state == "paused" } ?: records.firstOrNull()
        } else {
            records.firstOrNull { it.state == "playing" } ?: records.firstOrNull()
        }

    private fun isNotificationListenerGranted(): Boolean = runCatching {
        val flat = Settings.Secure.getString(
            context.contentResolver,
            ENABLED_NOTIFICATION_LISTENERS_KEY,
        ).orEmpty()
        val ownPkg = context.packageName
        flat.split(':').any { token ->
            ComponentName.unflattenFromString(token)?.packageName == ownPkg
        }
    }.getOrDefault(false)

    private fun MediaController.toSessionRecord(): SessionRecord {
        val meta = metadata
        val pb = playbackState
        val stateName = when (pb?.state) {
            PlaybackState.STATE_PLAYING -> "playing"
            PlaybackState.STATE_PAUSED -> "paused"
            PlaybackState.STATE_BUFFERING, PlaybackState.STATE_CONNECTING -> "buffering"
            PlaybackState.STATE_STOPPED, PlaybackState.STATE_NONE -> "stopped"
            else -> "other"
        }
        val duration = meta?.getLong(MediaMetadata.METADATA_KEY_DURATION)?.takeIf { it > 0L }
        val position = pb?.position?.takeIf {
            it >= 0L && it != PlaybackState.PLAYBACK_POSITION_UNKNOWN
        }
        return SessionRecord(
            controller = this,
            packageName = packageName,
            appLabel = resolveAppLabel(packageName),
            state = stateName,
            title = meta.firstNonBlank(
                MediaMetadata.METADATA_KEY_TITLE,
                MediaMetadata.METADATA_KEY_DISPLAY_TITLE,
            ),
            artist = meta.firstNonBlank(
                MediaMetadata.METADATA_KEY_ARTIST,
                MediaMetadata.METADATA_KEY_ALBUM_ARTIST,
                MediaMetadata.METADATA_KEY_WRITER,
            ),
            album = meta.firstNonBlank(MediaMetadata.METADATA_KEY_ALBUM),
            positionMs = position,
            durationMs = duration,
        )
    }

    private fun resolveAppLabel(pkg: String): String = runCatching {
        val pm = context.packageManager
        pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString()
    }.getOrDefault(pkg)

    private fun MediaMetadata?.firstNonBlank(vararg keys: String): String? {
        if (this == null) return null
        for (key in keys) {
            val value = getString(key)?.trim()
            if (!value.isNullOrEmpty()) return value.take(MAX_FIELD_CHARS)
        }
        return null
    }

    private fun statePriority(state: String): Int = when (state) {
        "playing" -> 0
        "buffering" -> 1
        "paused" -> 2
        else -> 3
    }

    private fun buildActionErrorJson(action: String, code: String): String =
        "{\"ok\":false,\"action\":${jsonQuote(action)},\"error\":${jsonQuote(code)}}"

    companion object {
        private const val ENABLED_NOTIFICATION_LISTENERS_KEY = "enabled_notification_listeners"
        private const val MAX_FIELD_CHARS = 200
        private val SUPPORTED_ACTIONS = setOf("play", "pause", "play_pause", "next", "previous", "seek")

        internal fun resolveTransportAction(action: String, state: String): String = when {
            action != "play_pause" -> action
            state == "playing" || state == "buffering" -> "pause"
            else -> "play"
        }

        internal fun jsonQuote(raw: String): String = buildString(raw.length + 4) {
            append('"')
            for (ch in raw) {
                when (ch) {
                    '"' -> append("\\\"")
                    '\\' -> append("\\\\")
                    '\b' -> append("\\b")
                    '\u000C' -> append("\\f")
                    '\n' -> append("\\n")
                    '\r' -> append("\\r")
                    '\t' -> append("\\t")
                    else -> if (ch.code < 0x20) {
                        append("\\u%04x".format(ch.code))
                    } else {
                        append(ch)
                    }
                }
            }
            append('"')
        }
    }
}
