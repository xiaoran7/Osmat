package dev.tanner.osmat

import androidx.lifecycle.Lifecycle
import dev.tanner.osmat.keepalive.OsmatWorkOverlayManager
import dev.tanner.osmat.keepalive.OsmatWorkOverlayView
import dev.tanner.osmat.keepalive.OsmatWorkOverlayView.Dock
import dev.tanner.osmat.keepalive.RemoteWork
import dev.tanner.osmat.keepalive.RemoteWorkMonitor
import dev.tanner.osmat.keepalive.WorkApproval
import dev.tanner.osmat.keepalive.OsmatWorkOverlayManager.OverlaySnapshot
import dev.tanner.osmat.keepalive.OsmatWorkOverlayManager.RunPhase
import dev.tanner.osmat.keepalive.WebViewRecoveryHelper
import dev.tanner.osmat.keepalive.WorkOverlayControls
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SessionStoreSupport
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Unit tests for Android WebView background-resume recovery & native floating work overlay reducer.
 * Author: Tanner
 */
class WorkOverlayAndRecoveryTest {
    @Test
    fun fixedPanelOnlyShrinksOnSmallDisplays() {
        assertEquals(312, WorkOverlayControls.fitDimension(312, 360))
        assertEquals(468, WorkOverlayControls.fitDimension(468, 540))
        assertEquals(150, WorkOverlayControls.fitDimension(300, 150))
        assertEquals(1, WorkOverlayControls.fitDimension(300, -1))
    }

    @Test
    fun foregroundCompletionAlertsOnceAndSkipsStoppedAndUnwatchedTurns() {
        val finished = mutableListOf<String>()
        val monitor = RemoteWorkMonitor({}, { finished.add(it.turnId) })
        val task = RemoteWork("pc", "hub", "one", 100, state = "running", start = true)
        monitor.update(task)
        monitor.update(task.copy(start = false, state = "completed"))
        monitor.update(task.copy(start = false, state = "idle"))
        monitor.update(task.copy(turnId = "two"))
        monitor.update(task.copy(turnId = "two", start = false, state = "stopped"))
        monitor.update(task.copy(turnId = "three", notifyOnFinish = false))
        monitor.update(task.copy(turnId = "three", start = false, state = "completed"))
        assertEquals(listOf("one"), finished)
    }

    @Test
    fun switchingWorkKeepsBothSessionsAndDoesNotSubscribeToExtraNotifications() {
        val monitor = RemoteWorkMonitor({}, { error("Unobserved task must stay silent") })
        val first = RemoteWork(runnerId = "one", hubSessionId = "a", turnId = "t", state = "running",
            start = true, startedAtMs = 1)
        val second = first.copy(runnerId = "two", notifyOnFinish = false)
        monitor.update(first)
        monitor.update(second)
        assertEquals(listOf(first, second), monitor.visibleWork())
        monitor.setBackground(true)
        monitor.update(second.copy(state = "completed"))
        assertEquals(listOf(first), monitor.visibleWork())
    }

    @Test
    fun sessionPreferencesSurviveUnrelatedChangesAndCanResetEffort() {
        val seed = listOf(SecureConfigStore.StoredSessionRecord(id = "one", title = "One", modelId = "base", createdAt = 1L, updatedAt = 1L))
        assertNull(SessionStoreSupport.patchMetadataInList(seed, "missing", "base", title = "Ghost"))
        val (_, sessions) = requireNotNull(SessionStoreSupport.patchMetadataInList(
            seed, "one", "base", modelId = "next", harnessMode = "auto", effort = "high", groupId = "grp_alpha",
        ))
        val (updated, all) = requireNotNull(SessionStoreSupport.patchMetadataInList(sessions, "one", "base", pinned = true))
        assertEquals("next", updated.modelId)
        assertEquals("auto", updated.harnessMode)
        assertEquals("high", updated.effort)
        assertEquals("grp_alpha", updated.groupId)
        assertEquals("grp_alpha", updated.toJson(includeEntries = false)["groupId"]?.toString()?.trim('"'))
        val (reset, _) = requireNotNull(SessionStoreSupport.patchMetadataInList(all, "one", "base", effort = "", groupId = ""))
        assertEquals("", reset.effort)
        assertEquals("", reset.groupId)
        assertEquals(JsonNull, reset.toJson(includeEntries = false)["groupId"])
    }

    @Test
    fun closingOneApprovalImmediatelyShowsTheNextAndKeepsMonitoringBoth() {
        val dismissed = mutableSetOf<String>()
        var current: RemoteWork? = null
        val monitor = RemoteWorkMonitor({ current = it }, { error("No task finished") }, dismissed)
        val first = RemoteWork(runnerId = "pc", hubSessionId = "one", turnId = "turn", startedAtMs = 1,
            start = true, state = "waiting", approval = WorkApproval("request-one"))
        val second = first.copy(hubSessionId = "two", approval = WorkApproval("request-two"))
        monitor.update(first)
        monitor.update(second)
        assertEquals(first, current)
        dismissed.add(first.overlayId)
        monitor.publish()
        assertEquals(second, current)
        dismissed.add(second.overlayId)
        monitor.publish()
        assertNull(current)
        assertTrue(monitor.isWatching(first.overlayId))
        assertTrue(monitor.isWatching(second.overlayId))
        val next = first.copy(turnId = "next", startedAtMs = 2)
        monitor.update(next)
        assertEquals(next, current)
    }

    @Test
    fun `only the active generation and turn identify a pending approval`() {
        val work = RemoteWork("pc", "hub", "turn", 100, state = "running", start = true)
        val snapshot = """{"runners":[{"runner_id":"pc","hello":{"pending_approvals":[
          {"hub_session_id":"hub","turn_id":"old","host_generation":"g","approval_id":"stale"},
          {"hub_session_id":"hub","turn_id":"turn","host_generation":"g","approval_id":"live",
            "command_preview":"echo hello","can_decline":false}]}}],
          "sessions":[{"runner_id":"pc","binding":{"hub_session_id":"hub","current_turn_id":"turn",
          "host_generation":"g","execution_state":"awaiting_permission"}}]}"""
        val waiting = RemoteWorkMonitor.reconcile(mapOf(work.key to work), snapshot).single()
        val approval = requireNotNull(waiting.approval)
        assertEquals("live", approval.id)
        assertEquals("echo hello", approval.target)
        assertFalse(approval.canDecline)
        val replaced = RemoteWorkMonitor.reconcile(mapOf(work.key to waiting), snapshot.replace("live", "next")).single()
        assertEquals("next", replaced.approval?.id)
        val wrongHost = snapshot.replace("\"host_generation\":\"g\",\"approval_id\"", "\"host_generation\":\"other\",\"approval_id\"")
        assertNull(RemoteWorkMonitor.reconcile(mapOf(work.key to waiting), wrongHost).single().approval)
    }

    @Test
    fun `both edges tuck the actual measured window and dragging away restores it`() {
        assertEquals(Dock.LEFT, OsmatWorkOverlayView.resolveDock(4, 300, 900, 12, -80, Dock.NONE))
        assertEquals(Dock.RIGHT, OsmatWorkOverlayView.resolveDock(590, 300, 900, 12, 110, Dock.NONE))
        assertEquals(Dock.NONE, OsmatWorkOverlayView.resolveDock(450, 40, 900, 12, -410, Dock.RIGHT))
        assertEquals(Dock.RIGHT, OsmatWorkOverlayView.resolveDock(860, 40, 900, 12, 3, Dock.RIGHT))
        assertEquals(Dock.NONE, OsmatWorkOverlayView.resolveDock(0, 40, 900, 12, -860, Dock.RIGHT))
        assertEquals(Dock.NONE, OsmatWorkOverlayView.resolveDock(860, 40, 900, 12, 860, Dock.LEFT))
        assertEquals(Dock.NONE, OsmatWorkOverlayView.resolveDock(8, 884, 900, 12, 3, Dock.NONE))
        assertEquals(Dock.RIGHT, OsmatWorkOverlayView.resolveDock(12, 884, 900, 12, 45, Dock.NONE))
        assertEquals(64 to 180, OsmatWorkOverlayManager.clampOverlayPosition(
            0, 1000, 320, 220, 400, 408, 24, 8, leftMinPx = 56,
        ))
    }

    @Test
    fun `remote completion only finishes the matching turn once and never restores a closed run from a late step`() {
        val finished = mutableListOf<RemoteWork>()
        var current: RemoteWork? = null
        val monitor = RemoteWorkMonitor({ current = it }, { finished.add(it) })
        monitor.setBackground(true)
        val first = RemoteWork("pc", "one", "turn1", 100, state = "running", start = true)
        val second = first.copy(hubSessionId = "two", turnId = "turn2", startedAtMs = 200)
        monitor.update(first)
        monitor.update(second)
        monitor.finishFromPush(second.key, first.turnId, 250)
        monitor.finishFromPush(second.key, "", 150)
        assertEquals(second, current)
        monitor.update(first.copy(state = "completed", start = false))
        assertEquals(second, current)
        monitor.update(first.copy(state = "idle", start = false))
        monitor.update(first.copy(step = "late", start = false))
        assertEquals(listOf(first.key), finished.map { it.key })
        monitor.finishFromPush(second.key, second.turnId, 260)
        monitor.update(second.copy(state = "idle", start = false))
        assertNull(current)
        assertEquals(1, finished.size)
    }

    @Test
    fun `resyncing the same turn keeps the hidden overlay identity and original timer`() {
        var current: RemoteWork? = null
        val monitor = RemoteWorkMonitor({ current = it }, { error("No task finished") })
        val task = RemoteWork("pc", "one", "turn", 100, state = "running", start = true)
        monitor.update(task)
        monitor.update(task.copy(startedAtMs = 300, step = "new step"))
        assertEquals(task.overlayId, current?.overlayId)
        assertEquals("new step", current?.step)
        monitor.update(task.copy(turnId = "next", startedAtMs = 400))
        assertFalse(monitor.isWatching(task.overlayId))
        assertEquals(400L, current?.startedAtMs)
    }

    @Test
    fun `model retries suspend the clock without finishing or changing the tracked task`() {
        var current: RemoteWork? = null
        val monitor = RemoteWorkMonitor({ current = it }, { error("Still retrying") })
        val task = RemoteWork("pc", "one", "turn", 1000, state = "running", start = true)
        monitor.update(task)
        monitor.update(task.copy(reconnecting = true))
        assertTrue(current!!.active)
        assertEquals(0L, current!!.timerStartedAtMs)
        monitor.update(task.copy(pausedMs = 6000))
        assertEquals(7000L, current!!.timerStartedAtMs)
        assertEquals(task.overlayId, current!!.overlayId)
        monitor.update(task.copy(turnId = "next", startedAtMs = 9000))
        assertEquals(9000L, current!!.timerStartedAtMs)
    }

    @Test
    fun `a missing network response pauses the timer without reporting success and a real result can still arrive`() {
        val finished = mutableListOf<RemoteWork>()
        var current: RemoteWork? = null
        val monitor = RemoteWorkMonitor({ current = it }, { finished.add(it) })
        monitor.setBackground(true)
        val task = RemoteWork("pc", "one", "turn", 123, state = "running", start = true)
        val requested = mapOf(task.key to task)
        monitor.update(task)
        val lost = RemoteWorkMonitor.reconcile(requested, null).single()
        monitor.update(lost)
        assertEquals("offline", current?.state)
        assertFalse(current!!.running)
        assertTrue(finished.isEmpty())
        fun snapshot(state: String, turn: String) =
            """{"sessions":[{"runner_id":"pc","online":true,"binding":{"hub_session_id":"one","current_turn_id":$turn,"execution_state":"$state"}}]}"""
        val recovered = RemoteWorkMonitor.reconcile(mapOf(task.key to lost), snapshot("running", "\"turn\"")).single()
        monitor.update(recovered, fromSnapshot = true)
        assertEquals(task.startedAtMs, current?.startedAtMs)
        assertTrue(current!!.running)
        assertTrue(RemoteWorkMonitor.reconcile(requested, snapshot("running", "\"new\"")).single().stopped)
        monitor.update(RemoteWorkMonitor.reconcile(requested, snapshot("idle", "null")).single())
        assertTrue(finished.single().completed)
        assertNull(current)
        monitor.update(task.copy(turnId = "next"))
        monitor.update(task.copy(turnId = "next", state = "cancelled", start = false))
        assertTrue(finished.single().completed)
        assertNull(current)
    }

    @Test
    fun `network loss and pending prompts keep the last verified turn without stale ticking or duplicate replies`() {
        val task = Json.decodeFromString<RemoteWork>(
            """{"runnerId":"pc","hubSessionId":"one","turnId":"turn","startedAtMs":123,"activityAtMs":120,
                "state":"running","start":true,"step":"review","deviceName":"Studio","agent":"Codex","totalSteps":2,
                "steps":[{"id":"1","label":"review","status":"running"}]}""",
        )
        var current: RemoteWork? = null
        val finished = mutableListOf<RemoteWork>()
        val monitor = RemoteWorkMonitor({ current = it }, { finished.add(it) })
        monitor.setBackground(true)
        monitor.update(task)
        monitor.setNetworkAvailable(false)
        assertEquals("network_lost", current?.state)
        monitor.setNetworkAvailable(true)
        monitor.update(task.copy(start = false))
        assertEquals("unknown", current?.state)
        fun checkState(state: String, activity: Long = 120) {
            val payload = """{"sessions":[{"runner_id":"pc","hub_session_id":"one","last_activity_at_ms":$activity,"execution_state":"$state"}]}"""
            val next = RemoteWorkMonitor.reconcile(mapOf(task.key to current!!), payload).single()
            monitor.update(next, fromSnapshot = true)
        }
        checkState("running")
        assertEquals("review", current?.step)
        assertEquals("Studio", current?.deviceName)
        checkState("awaiting_permission")
        assertEquals("waiting", current?.state)
        checkState("awaiting_input")
        assertEquals("waiting_input", current?.state)
        assertFalse(current!!.running)
        checkState("running", 140)
        assertEquals(123L, current?.startedAtMs)
        assertEquals("", current?.step)
        assertEquals("previous", current?.steps?.single()?.status)
        assertTrue(finished.isEmpty())
        checkState("completed", 141)
        monitor.update(task.copy(start = false, state = "idle"))
        assertEquals(1, finished.size)
        assertNull(current)
    }

    @Test
    fun `only a complete snapshot can remove a missing task without a completion alert`() {
        val task = RemoteWork("pc", "one", "turn", 123, state = "running", start = true)
        val requested = mapOf(task.key to task)
        for (payload in listOf("""{"sessions":[],"has_more":true}""", """{"ok":false,"sessions":[]}""", "invalid")) {
            assertEquals("offline", RemoteWorkMonitor.reconcile(requested, payload).single().state)
        }
        val missing = RemoteWorkMonitor.reconcile(requested, """{"ok":true,"sessions":[]}""").single()
        assertTrue(missing.stopped)
        val monitor = RemoteWorkMonitor({}, { error("A missing session must not trigger an alert") })
        monitor.setBackground(true)
        monitor.update(task)
        monitor.setNetworkAvailable(false)
        assertTrue(monitor.isWatching(task.overlayId))
        monitor.setNetworkAvailable(true)
        monitor.update(missing)
        assertFalse(monitor.isWatching(task.overlayId))
    }

    @Test
    fun `desktop previews share runner discovery and never finish from an idle control binding alone`() {
        val task = RemoteWork("pc", "one", startedAtMs = 123, state = "running", desktopSessionId = "native")
        val other = task.copy(hubSessionId = "two", desktopSessionId = "other")
        val requested = mapOf(task.key to task, other.key to other)
        val sessions = """{"sessions":[{"runner_id":"pc","hub_session_id":"one","execution_state":"idle"},
            {"runner_id":"pc","hub_session_id":"two","execution_state":"unknown"}]}"""
        var requests = 0
        fun lookup(active: Boolean): String {
            requests++
            return """{"hello":{"discovery":{"candidates":[{"provider_session_id":"native","desktop_active":$active,"execution_state":"idle"},
                {"provider_session_id":"other","desktop_active":true}]}}}"""
        }
        assertTrue(RemoteWorkMonitor.reconcile(requested, sessions) { lookup(true) }.isEmpty())
        assertEquals(1, requests)
        val done = RemoteWorkMonitor.reconcile(requested, sessions) { lookup(false) }.single()
        assertEquals(task.key, done.key)
        assertTrue(done.completed)
        assertTrue(RemoteWorkMonitor.reconcile(requested, sessions).all { it.state == "unknown" })
    }

    @Test
    fun `interrupted desktop preview expires without a completion alert and resumes on new activity`() {
        val task = RemoteWork("pc", "one", state = "running", startedAtMs = 123, desktopSessionId = "native")
        val snapshot = """{"sessions":[{"runner_id":"pc","hub_session_id":"one","execution_state":"running"}]}"""
        var elapsedMs = 1_000L
        val tracker = dev.tanner.osmat.keepalive.DesktopPreviewExpiryTracker { elapsedMs }
        fun reconcile(remoteActivityMs: Long) = RemoteWorkMonitor.reconcile(
            mapOf(task.key to task), snapshot, previewExpiryTracker = tracker,
        ) {
            """{"hello":{"discovery":{"candidates":[{"provider_session_id":"native","provider":"codex",
                "execution_state":"running","desktop_active":true,"last_activity_at_ms":$remoteActivityMs}]}}}"""
        }
        assertTrue(reconcile(100_000L).isEmpty())
        elapsedMs += 30 * 60_000L
        val expired = reconcile(100_000L).single()
        assertEquals("unknown", expired.state)
        assertFalse(expired.completed)
        assertTrue(reconcile(105_000L).isEmpty())
    }

    @Test
    fun `controlled Codex status without a turn checks native work before keeping the overlay active`() {
        val task = RemoteWork("pc", "one", "turn", 123, state = "running", start = true)
        val requested = mapOf(task.key to task)
        val snapshot = """{"sessions":[{"runner_id":"pc","provider":"codex","online":true,"binding":{
            "hub_session_id":"one","provider_session_id":"native","current_turn_id":null,
            "control_connected":true,"execution_state":"running"}}]}"""
        val hello = """{"hello":{"discovery":{"candidates":[{"provider_session_id":"native",
            "execution_state":"idle","desktop_active":false}]}}}"""
        assertTrue(RemoteWorkMonitor.reconcile(requested, snapshot) { hello }.single().completed)
        assertTrue(RemoteWorkMonitor.reconcile(requested, snapshot) { hello.replace("false", "true") }.isEmpty())
        assertTrue(RemoteWorkMonitor.reconcile(requested, snapshot) { hello.replace("idle", "running") }.isEmpty())
        assertEquals("unknown", RemoteWorkMonitor.reconcile(requested, snapshot).single().state)
        assertTrue(RemoteWorkMonitor.reconcile(requested, snapshot.replace("null", "\"turn\"")) {
            error("A known active turn should not need discovery")
        }.isEmpty())
    }

    @Test
    fun `offline runner and unknown status cannot turn a task into a successful reply`() {
        val task = RemoteWork("pc", "one", "turn", 123, state = "running", start = true)
        val requested = mapOf(task.key to task)
        val offline = """{"runners":[{"runner_id":"pc","online":false}],"sessions":[{"runner_id":"pc","hub_session_id":"one","execution_state":"idle"}]}"""
        assertEquals("workstation_offline", RemoteWorkMonitor.reconcile(requested, offline).single().state)
        val error = """{"ok":false,"sessions":[{"runner_id":"pc","hub_session_id":"one","execution_state":"idle"}]}"""
        assertEquals("offline", RemoteWorkMonitor.reconcile(requested, error).single().state)
        val unknown = """{"sessions":[{"runner_id":"pc","desktop_active":true,"binding":{"hub_session_id":"one","execution_state":"unknown","control_connected":true}}]}"""
        assertEquals("unknown", RemoteWorkMonitor.reconcile(requested, unknown).single().state)
    }

    @Test
    fun `same-port service reconnect hot-syncs token instead of triggering white-screen full reload`() {
        assertTrue(
            WebViewRecoveryHelper.shouldHotSyncTokenInsteadOfReload(
                boundPort = 4391,
                loadedLoopbackPort = 4391,
                currentUrl = "http://127.0.0.1:4391/index.html",
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldHotSyncTokenInsteadOfReload(
                boundPort = 4392,
                loadedLoopbackPort = 4391,
                currentUrl = "http://127.0.0.1:4391/index.html",
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldHotSyncTokenInsteadOfReload(
                boundPort = 4391,
                loadedLoopbackPort = 4391,
                currentUrl = "file:///android_asset/web/index.html",
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldHotSyncTokenInsteadOfReload(
                boundPort = 0,
                loadedLoopbackPort = 0,
                currentUrl = null,
            ),
        )
    }

    @Test
    fun `auto recovery rate-limits retries and respects cooldown`() {
        assertTrue(WebViewRecoveryHelper.shouldAttemptAutoRecovery(nowMs = 10_000L, lastRecoveryAtMs = 0L, consecutiveRecoveries = 0))
        assertFalse(WebViewRecoveryHelper.shouldAttemptAutoRecovery(nowMs = 11_000L, lastRecoveryAtMs = 10_000L, consecutiveRecoveries = 1))
        assertTrue(WebViewRecoveryHelper.shouldAttemptAutoRecovery(nowMs = 12_600L, lastRecoveryAtMs = 10_000L, consecutiveRecoveries = 1))
        assertFalse(WebViewRecoveryHelper.shouldAttemptAutoRecovery(nowMs = 50_000L, lastRecoveryAtMs = 10_000L, consecutiveRecoveries = 4))
    }

    @Test
    fun `auto recovery resets consecutive budget after quiet window while capping within window`() {
        val windowMs = WebViewRecoveryHelper.RECOVERY_WINDOW_RESET_MS
        assertFalse(
            WebViewRecoveryHelper.shouldAttemptAutoRecovery(
                nowMs = 10_000L + windowMs - 1L,
                lastRecoveryAtMs = 10_000L,
                consecutiveRecoveries = 4,
            ),
        )
        assertEquals(
            4,
            WebViewRecoveryHelper.effectiveConsecutiveRecoveries(
                nowMs = 10_000L + windowMs - 1L,
                lastRecoveryAtMs = 10_000L,
                consecutiveRecoveries = 4,
            ),
        )
        assertTrue(
            WebViewRecoveryHelper.shouldAttemptAutoRecovery(
                nowMs = 10_000L + windowMs,
                lastRecoveryAtMs = 10_000L,
                consecutiveRecoveries = 4,
            ),
        )
        assertEquals(
            0,
            WebViewRecoveryHelper.effectiveConsecutiveRecoveries(
                nowMs = 10_000L + windowMs,
                lastRecoveryAtMs = 10_000L,
                consecutiveRecoveries = 4,
            ),
        )
        assertEquals(
            1,
            WebViewRecoveryHelper.nextConsecutiveRecoveries(
                nowMs = 10_000L + windowMs,
                lastRecoveryAtMs = 10_000L,
                consecutiveRecoveries = 4,
            ),
        )
        assertEquals(
            3,
            WebViewRecoveryHelper.nextConsecutiveRecoveries(
                nowMs = 12_600L,
                lastRecoveryAtMs = 10_000L,
                consecutiveRecoveries = 2,
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldAttemptAutoRecovery(
                nowMs = 500_000L,
                lastRecoveryAtMs = 0L,
                consecutiveRecoveries = 4,
            ),
        )
    }

    @Test
    fun `healthy loopback url check only accepts trusted loaded loopback origin`() {
        assertTrue(WebViewRecoveryHelper.isHealthyLoopbackUrl("http://127.0.0.1:4391/index.html?osmat_token=abc", 4391))
        assertTrue(WebViewRecoveryHelper.isHealthyLoopbackUrl("http://127.0.0.1:4391/", 4391))
        assertTrue(WebViewRecoveryHelper.isHealthyLoopbackUrl("http://127.0.0.1:4391", 4391))
        assertFalse(WebViewRecoveryHelper.isHealthyLoopbackUrl("http://127.0.0.1:43910/index.html", 4391))
        assertFalse(WebViewRecoveryHelper.isHealthyLoopbackUrl("http://127.0.0.1:4392/index.html", 4391))
        assertFalse(WebViewRecoveryHelper.isHealthyLoopbackUrl("http://127.0.0.1:4391/index.html", 0))
        assertFalse(WebViewRecoveryHelper.isHealthyLoopbackUrl("file:///android_asset/web/index.html", 4391))
        assertFalse(WebViewRecoveryHelper.isHealthyLoopbackUrl("http://127.0.0.1/", 4391))
        assertFalse(WebViewRecoveryHelper.isHealthyLoopbackUrl("about:blank", 4391))
        assertFalse(WebViewRecoveryHelper.isHealthyLoopbackUrl("https://example.com/", 4391))
        assertFalse(WebViewRecoveryHelper.isHealthyLoopbackUrl(null, 4391))
        assertFalse(
            WebViewRecoveryHelper.shouldHotSyncTokenInsteadOfReload(
                boundPort = 4391,
                loadedLoopbackPort = 0,
                currentUrl = "http://127.0.0.1/",
            ),
        )
    }

    @Test
    fun `fallback html renders retry button and bridge retry guard blocks external origins`() {
        val html = WebViewRecoveryHelper.buildFallbackHtml("2.10.5")
        assertTrue(html.contains("Osmat Edge v2.10.5"))
        assertTrue(html.contains("<button"))
        assertTrue(html.contains("OsmatAndroidBridge.retryWorkbenchLoad"))

        val escapedHtml = WebViewRecoveryHelper.buildFallbackHtml("1.0<script>")
        assertFalse(escapedHtml.contains("<script>"))
        assertTrue(escapedHtml.contains("1.0&lt;script&gt;"))

        assertTrue(WebViewRecoveryHelper.isRetryAllowedOrigin(WebViewRecoveryHelper.FALLBACK_BASE_URL, loadedLoopbackPort = 0))
        assertTrue(WebViewRecoveryHelper.isRetryAllowedOrigin("file:///android_asset/web/index.html", loadedLoopbackPort = 0))
        assertTrue(WebViewRecoveryHelper.isRetryAllowedOrigin("http://127.0.0.1:4391/index.html", loadedLoopbackPort = 4391, boundPort = 4391))
        assertFalse(WebViewRecoveryHelper.isRetryAllowedOrigin(WebViewRecoveryHelper.FALLBACK_BASE_URL, loadedLoopbackPort = 4391, boundPort = 4391))
        assertFalse(WebViewRecoveryHelper.isRetryAllowedOrigin("about:blank", loadedLoopbackPort = 0))
        assertFalse(WebViewRecoveryHelper.isRetryAllowedOrigin("https://evil.example/", loadedLoopbackPort = 0))
        assertFalse(WebViewRecoveryHelper.isRetryAllowedOrigin("http://127.0.0.1:9999/index.html", loadedLoopbackPort = 0, boundPort = 4391))
        assertFalse(WebViewRecoveryHelper.isRetryAllowedOrigin(null, loadedLoopbackPort = 0))
    }

    @Test
    fun `token sync and resume probe scripts safely escape inputs and dispatch resume event`() {
        val syncJs = WebViewRecoveryHelper.buildSyncLoopbackTokenJs("tok_\"quoted\"_123")
        assertTrue(syncJs.contains("window.__osmatSyncLoopbackToken"))
        assertTrue(syncJs.contains("""\"quoted\""""))

        val probeJs = WebViewRecoveryHelper.buildResumeProbeJs(backgroundDurationMs = 45_000L)
        assertTrue(probeJs.contains("osmat:android-resumed"))
        assertTrue(probeJs.contains("backgroundDurationMs:45000"))
        assertTrue(probeJs.contains("document.getElementById('root')"))
        assertTrue(probeJs.contains("0.999"))
    }

    @Test
    fun `overlay event reducer tracks tool lifecycle, approvals and terminal phases`() {
        var snap = OverlaySnapshot(sessionId = "local-chat")
        snap = OsmatWorkOverlayManager.reduceLocalEvent(snap, "run_start", null)
        assertEquals("正在思考", snap.statusLabel)
        snap = OsmatWorkOverlayManager.reduceLocalEvent(
            snap,
            "tool_start",
            buildJsonObject {
                put("toolName", "phone_screen_observe")
                put("toolCallId", "call_1")
            },
        )
        assertEquals(RunPhase.RUNNING, snap.phase)
        assertEquals("观察手机屏幕", snap.statusLabel)
        assertEquals(1, snap.steps.size)
        assertEquals("running", snap.steps[0].status)

        snap = OsmatWorkOverlayManager.reduceLocalEvent(
            snap,
            "tool_end",
            buildJsonObject {
                put("toolCallId", "call_1")
                put("status", "completed")
            },
        )
        assertEquals("completed", snap.steps[0].status)
        assertTrue(snap.statusLabel.isBlank())

        snap = OsmatWorkOverlayManager.reduceLocalEvent(
            snap,
            "text_delta",
            buildJsonObject { put("delta", "已读取当前学习通页面内容") },
        )
        assertTrue(snap.statusLabel.isBlank())

        snap = OsmatWorkOverlayManager.reduceLocalEvent(
            snap,
            "approval_needed",
            buildJsonObject { put("toolName", "phone_act"); put("approvalId", "approval"); put("reason", "请确认操作") },
        )
        assertEquals(RunPhase.APPROVAL, snap.phase)
        assertTrue(snap.statusLabel.contains("需确认"))
        assertTrue(snap.statusLabel.contains("操作手机界面"))
        assertEquals("请确认操作", snap.approval?.reason)
        assertEquals("local-chat", snap.sessionId)
        val concurrent = OsmatWorkOverlayManager.reduceLocalEvent(snap, "text_delta",
            buildJsonObject { put("delta", "更新") })
        assertEquals(RunPhase.APPROVAL, concurrent.phase)
        assertEquals(snap.approval, concurrent.approval)
        assertEquals(snap, OsmatWorkOverlayManager.reduceLocalEvent(snap, "approval_resolved",
            buildJsonObject { put("approvalId", "other") }))

        snap = OsmatWorkOverlayManager.reduceLocalEvent(snap, "approval_resolved", null)
        assertNull(snap.approval)
        assertEquals(RunPhase.RUNNING, snap.phase)

        val done = OsmatWorkOverlayManager.reduceLocalEvent(snap, "run_done", null)
        assertEquals(RunPhase.COMPLETED, done.phase)
        assertEquals("已完成", done.statusLabel)

        val aborted = OsmatWorkOverlayManager.reduceLocalEvent(
            snap,
            "run_error",
            buildJsonObject { put("code", "RUN_ABORTED") },
        )
        assertEquals(RunPhase.FAILED, aborted.phase)
        assertEquals("已停止", aborted.statusLabel)
    }

    @Test
    fun `overlay humanizes tool labels and clamps drag positions`() {
        assertEquals("观察手机屏幕", OsmatWorkOverlayManager.humanizeOverlayTool("phone_screen_observe"))
        assertEquals("操作手机界面", OsmatWorkOverlayManager.humanizeOverlayTool("phone_act"))
        assertEquals("执行终端命令", OsmatWorkOverlayManager.humanizeOverlayTool("termux_exec"))
        // Clamps overlay drag / expanded card strictly inside screen bounds
        assertEquals(
            200 to 1900,
            OsmatWorkOverlayManager.clampOverlayPosition(
                x = 9999,
                y = 9999,
                viewWidthPx = 860,
                viewHeightPx = 480,
                screenWidthPx = 1080,
                screenHeightPx = 2400,
                topMinPx = 72,
                edgeMarginPx = 20,
            ),
        )
        assertEquals(
            20 to 72,
            OsmatWorkOverlayManager.clampOverlayPosition(
                x = -50,
                y = -10,
                viewWidthPx = 400,
                viewHeightPx = 120,
                screenWidthPx = 1080,
                screenHeightPx = 2400,
                topMinPx = 72,
                edgeMarginPx = 20,
            ),
        )
    }

    @Test
    fun `finishFromPush applies 5s clock skew tolerance only when turnId matches and strictly rejects older blank-turn pushes`() {
        var current: RemoteWork? = null
        val monitor = RemoteWorkMonitor({ current = it }, {})
        monitor.setBackground(true)
        val task = RemoteWork("pc", "skew", "turn-exact", 20_000L, state = "running", start = true)
        monitor.update(task)

        // Blank turnId even 1ms before startedAtMs must NOT finish a newly started turn
        monitor.finishFromPush(task.key, "", 19_999L)
        assertEquals(task, current)

        // Matching turnId older than 5s tolerance is still ignored
        monitor.finishFromPush(task.key, "turn-exact", 14_999L)
        assertEquals(task, current)

        // Matching turnId within 5s lagging server clock tolerance finishes the turn
        monitor.finishFromPush(task.key, "turn-exact", 18_000L)
        assertNull(current)
    }

    @Test
    fun `adaptive polling keeps 5s when screen is interactive without FCM and caps overlay-visible FCM polling at 15s`() {
        // Screen on, FCM inactive -> responsive 5s polling regardless of keepalive
        assertEquals(
            5_000L,
            RemoteWorkMonitor.nextPollIntervalMs(
                currentIntervalMs = 5_000L,
                hasActiveWork = true,
                screenInteractive = true,
                fcmActive = false,
                persistentKeepAlive = false,
            ),
        )
        assertEquals(
            5_000L,
            RemoteWorkMonitor.nextPollIntervalMs(
                currentIntervalMs = 30_000L,
                hasActiveWork = true,
                screenInteractive = true,
                fcmActive = false,
                persistentKeepAlive = false,
            ),
        )

        // Screen off with FCM active -> 15s -> 30s -> 60s -> 120s cap
        var interval = RemoteWorkMonitor.STATUS_CHECK_MS
        val screenOffSteps = mutableListOf<Long>()
        repeat(5) {
            interval = RemoteWorkMonitor.nextPollIntervalMs(
                currentIntervalMs = interval,
                hasActiveWork = true,
                screenInteractive = false,
                fcmActive = true,
                persistentKeepAlive = false,
            )
            screenOffSteps.add(interval)
        }
        assertEquals(listOf(15_000L, 30_000L, 60_000L, 120_000L, 120_000L), screenOffSteps)

        // Screen on with FCM active and persistentKeepAlive disabled (no overlay) -> 15s -> 30s -> 60s cap
        var fcmInterval = RemoteWorkMonitor.STATUS_CHECK_MS
        val fcmSteps = mutableListOf<Long>()
        repeat(4) {
            fcmInterval = RemoteWorkMonitor.nextPollIntervalMs(
                currentIntervalMs = fcmInterval,
                hasActiveWork = true,
                screenInteractive = true,
                fcmActive = true,
                persistentKeepAlive = false,
                overlayVisible = false,
            )
            fcmSteps.add(fcmInterval)
        }
        assertEquals(listOf(15_000L, 30_000L, 60_000L, 60_000L), fcmSteps)

        // Screen on with FCM active AND floating overlay showing -> capped at 15s so overlay updates stay responsive
        var overlayInterval = RemoteWorkMonitor.STATUS_CHECK_MS
        val overlaySteps = mutableListOf<Long>()
        repeat(4) {
            overlayInterval = RemoteWorkMonitor.nextPollIntervalMs(
                currentIntervalMs = overlayInterval,
                hasActiveWork = true,
                screenInteractive = true,
                fcmActive = true,
                persistentKeepAlive = false,
                overlayVisible = true,
            )
            overlaySteps.add(overlayInterval)
        }
        assertEquals(listOf(15_000L, 15_000L, 15_000L, 15_000L), overlaySteps)

        // Screen on with FCM active and explicit persistentKeepAlive enabled -> keeps 5s
        assertEquals(
            5_000L,
            RemoteWorkMonitor.nextPollIntervalMs(
                currentIntervalMs = 5_000L,
                hasActiveWork = true,
                screenInteractive = true,
                fcmActive = true,
                persistentKeepAlive = true,
            ),
        )
    }

    @Test
    fun `monitor resets backoff on foreground return and screen interactive changes`() {
        var interactive = false
        var fcmActive = true
        val monitor = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            isScreenInteractive = { interactive },
            isFcmActive = { fcmActive },
            isPersistentKeepAlive = { false },
        )
        monitor.setBackground(true)
        monitor.update(RemoteWork("pc", "one", "turn1", 10_000, state = "running", start = true))

        assertEquals(15_000L, monitor.advancePollInterval())
        assertEquals(30_000L, monitor.advancePollInterval())
        assertEquals(60_000L, monitor.advancePollInterval())
        assertEquals(120_000L, monitor.advancePollInterval())
        assertEquals(120_000L, monitor.currentPollIntervalMs())

        // Returning to foreground resets backoff immediately
        monitor.setBackground(false)
        assertEquals(RemoteWorkMonitor.STATUS_CHECK_MS, monitor.currentPollIntervalMs())

        // Back in background with screen off backs off again, then waking screen resets backoff
        monitor.setBackground(true)
        assertEquals(15_000L, monitor.advancePollInterval())
        assertEquals(30_000L, monitor.advancePollInterval())
        interactive = true
        fcmActive = false
        monitor.onScreenInteractiveChanged(true)
        assertEquals(RemoteWorkMonitor.STATUS_CHECK_MS, monitor.currentPollIntervalMs())
        assertEquals(5_000L, monitor.advancePollInterval())
    }

    @Test
    fun `recovery session key preserves pending deep link before falling back to floating and active keys`() {
        assertEquals(
            "ah:pc::hub-deep",
            WebViewRecoveryHelper.resolveRecoverySessionKey(" ah:pc::hub-deep ", "local-1", "local-2"),
        )
        assertEquals(
            "local-1",
            WebViewRecoveryHelper.resolveRecoverySessionKey("   ", " local-1 ", "local-2"),
        )
        assertEquals(
            "ah:pc::hub-active",
            WebViewRecoveryHelper.resolveRecoverySessionKey(null, "", "ah:pc::hub-active"),
        )
        assertNull(WebViewRecoveryHelper.resolveRecoverySessionKey(null, " ", ""))
    }

    @Test
    fun `background recovery pauses recreated WebView only when activity is stopped without floating session`() {
        assertTrue(WebViewRecoveryHelper.shouldPauseRecoveredWebView(Lifecycle.State.CREATED, showingFloatingSession = false))
        assertTrue(WebViewRecoveryHelper.shouldPauseRecoveredWebView(Lifecycle.State.INITIALIZED, showingFloatingSession = false))
        assertTrue(WebViewRecoveryHelper.shouldPauseRecoveredWebView(Lifecycle.State.DESTROYED, showingFloatingSession = false))
        assertFalse(WebViewRecoveryHelper.shouldPauseRecoveredWebView(Lifecycle.State.CREATED, showingFloatingSession = true))
        assertFalse(WebViewRecoveryHelper.shouldPauseRecoveredWebView(Lifecycle.State.STARTED, showingFloatingSession = false))
        assertFalse(WebViewRecoveryHelper.shouldPauseRecoveredWebView(Lifecycle.State.RESUMED, showingFloatingSession = false))
        assertFalse(WebViewRecoveryHelper.shouldPauseRecoveredWebView(Lifecycle.State.RESUMED, showingFloatingSession = true))
    }

    @Test
    fun `screen off closes open floating session window while screen on leaves overlay untouched`() {
        assertTrue(OsmatWorkOverlayManager.shouldCloseSessionWindowOnScreenChange(interactive = false, hasSessionWindow = true))
        assertFalse(OsmatWorkOverlayManager.shouldCloseSessionWindowOnScreenChange(interactive = false, hasSessionWindow = false))
        assertFalse(OsmatWorkOverlayManager.shouldCloseSessionWindowOnScreenChange(interactive = true, hasSessionWindow = true))
        assertFalse(OsmatWorkOverlayManager.shouldCloseSessionWindowOnScreenChange(interactive = true, hasSessionWindow = false))
    }
}
