package dev.tanner.osmat

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import androidx.lifecycle.Lifecycle
import dev.tanner.osmat.keepalive.OsmatWorkOverlayManager
import dev.tanner.osmat.keepalive.OsmatWorkOverlayView
import dev.tanner.osmat.keepalive.WebViewRecoveryHelper
import dev.tanner.osmat.keepalive.WebViewSecurityPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure-Kotlin unit tests for background WebView recovery with floating overlay restore.
 *
 * Author: Tanner
 */
class FloatingOverlayRecoveryTest {

    @After
    fun tearDown() {
        OsmatWorkOverlayManager.closeSessionWindow()
    }

    private fun fakeContext(): Context {
        val prefs = object : SharedPreferences {
            private val values = mutableMapOf<String, Any?>()
            override fun getAll(): MutableMap<String, *> = values
            override fun getString(key: String?, defValue: String?): String? = values[key] as? String ?: defValue
            override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? = defValues
            override fun getInt(key: String?, defValue: Int): Int = values[key] as? Int ?: defValue
            override fun getLong(key: String?, defValue: Long): Long = values[key] as? Long ?: defValue
            override fun getFloat(key: String?, defValue: Float): Float = values[key] as? Float ?: defValue
            override fun getBoolean(key: String?, defValue: Boolean): Boolean = values[key] as? Boolean ?: defValue
            override fun contains(key: String?): Boolean = values.containsKey(key)
            override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
                override fun putString(key: String?, value: String?) = apply { if (key != null) values[key] = value }
                override fun putStringSet(key: String?, values: MutableSet<String>?) = this
                override fun putInt(key: String?, value: Int) = apply { if (key != null) values[key] = value }
                override fun putLong(key: String?, value: Long) = apply { if (key != null) values[key] = value }
                override fun putFloat(key: String?, value: Float) = apply { if (key != null) values[key] = value }
                override fun putBoolean(key: String?, value: Boolean) = apply { if (key != null) values[key] = value }
                override fun remove(key: String?) = apply { values.remove(key) }
                override fun clear() = apply { values.clear() }
                override fun commit(): Boolean = true
                override fun apply() {}
            }
            override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
            override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
        }
        return object : ContextWrapper(null) {
            override fun getApplicationContext(): Context = this
            override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = prefs
        }
    }

    private fun seedDeferredRecovery(
        wasShowingOverlay: Boolean = true,
        sessionKey: String? = "ah:pc::sess-42",
        action: WebViewRecoveryHelper.LoopbackRecoveryAction =
            WebViewRecoveryHelper.LoopbackRecoveryAction.RENDER_FALLBACK_AND_BIND_SERVICE,
    ) {
        val reopened = OsmatWorkOverlayManager.restoreAfterRecovery(
            owner = null,
            lifecycleState = Lifecycle.State.CREATED,
            snapshot = WebViewRecoveryHelper.OverlayRecoverySnapshot(
                hadOverlay = true,
                wasShowingOverlay = wasShowingOverlay,
            ),
            sessionKey = sessionKey,
            loopbackAction = action,
            reopen = { _, _ -> false },
        )
        assertFalse(reopened)
        assertTrue(OsmatWorkOverlayManager.hasDeferredRecovery)
    }

    @Test
    fun `overlay recovery action reopens docked or expanded only in CREATED when overlay existed`() {
        val expanded = WebViewRecoveryHelper.resolveOverlayRecoveryAction(
            lifecycleState = Lifecycle.State.CREATED,
            snapshot = WebViewRecoveryHelper.OverlayRecoverySnapshot(hadOverlay = true, wasShowingOverlay = true),
        )
        assertTrue(expanded.shouldReopen)
        assertTrue(expanded.expand)

        val docked = WebViewRecoveryHelper.resolveOverlayRecoveryAction(
            lifecycleState = Lifecycle.State.CREATED,
            snapshot = WebViewRecoveryHelper.OverlayRecoverySnapshot(hadOverlay = true, wasShowingOverlay = false),
        )
        assertTrue(docked.shouldReopen)
        assertFalse(docked.expand)

        val absent = WebViewRecoveryHelper.resolveOverlayRecoveryAction(
            lifecycleState = Lifecycle.State.CREATED,
            snapshot = WebViewRecoveryHelper.OverlayRecoverySnapshot(hadOverlay = false, wasShowingOverlay = false),
        )
        assertFalse(absent.shouldReopen)
        assertFalse(absent.expand)

        val malformedAbsent = WebViewRecoveryHelper.resolveOverlayRecoveryAction(
            lifecycleState = Lifecycle.State.CREATED,
            snapshot = WebViewRecoveryHelper.OverlayRecoverySnapshot(hadOverlay = false, wasShowingOverlay = true),
        )
        assertFalse(malformedAbsent.shouldReopen)
        assertFalse(malformedAbsent.expand)
    }

    @Test
    fun `overlay recovery action never reopens in STARTED RESUMED INITIALIZED or DESTROYED`() {
        val snapshot = WebViewRecoveryHelper.OverlayRecoverySnapshot(hadOverlay = true, wasShowingOverlay = true)
        listOf(
            Lifecycle.State.STARTED,
            Lifecycle.State.RESUMED,
            Lifecycle.State.INITIALIZED,
            Lifecycle.State.DESTROYED,
        ).forEach { state ->
            val action = WebViewRecoveryHelper.resolveOverlayRecoveryAction(state, snapshot)
            assertFalse("Expected shouldReopen=false in $state", action.shouldReopen)
            assertFalse("Expected expand=false in $state", action.expand)
        }
    }

    @Test
    fun `pre-teardown snapshot preserves expanded vs docked state across close and pause ordering`() {
        fun simulateBackgroundRecovery(hadOverlay: Boolean, wasShowing: Boolean): Triple<Boolean, Boolean, Boolean> {
            val snapshot = WebViewRecoveryHelper.OverlayRecoverySnapshot(hadOverlay, wasShowing)
            // Teardown clears live overlay state before recreating WebView.
            var hasSessionWindow = false
            var showingSession = false

            val action = WebViewRecoveryHelper.resolveOverlayRecoveryAction(Lifecycle.State.CREATED, snapshot)
            if (action.shouldReopen) {
                hasSessionWindow = true
                showingSession = action.expand
            }
            val shouldPause = WebViewRecoveryHelper.shouldPauseRecoveredWebView(
                lifecycleState = Lifecycle.State.CREATED,
                showingFloatingSession = showingSession,
            )
            return Triple(hasSessionWindow, showingSession, shouldPause)
        }

        // Expanded floating session stays expanded and unpaused during reload.
        assertEquals(Triple(true, true, false), simulateBackgroundRecovery(hadOverlay = true, wasShowing = true))
        // Docked handle reattaches docked and pauses hidden WebView until expanded.
        assertEquals(Triple(true, false, true), simulateBackgroundRecovery(hadOverlay = true, wasShowing = false))
        // No overlay before crash stays closed and pauses stopped WebView.
        assertEquals(Triple(false, false, true), simulateBackgroundRecovery(hadOverlay = false, wasShowing = false))
    }

    @Test
    fun `recovery session key fallback keeps shouldOpenSessionWindow eligible after onPageStarted clears live keys`() {
        val preserved = WebViewRecoveryHelper.resolveRecoverySessionKey(
            pendingDeepLinkSessionKey = null,
            floatingSessionKey = "ah:pc::sess-42",
            activeSessionKey = "",
        )
        assertEquals("ah:pc::sess-42", preserved)

        assertTrue(
            OsmatWorkOverlayManager.shouldOpenSessionWindow(
                hasExistingWindow = false,
                floatingSessionKey = preserved.orEmpty(),
                enabled = true,
                overlayPermissionGranted = true,
                keyguardLocked = false,
                fileChooserHidden = false,
                screenInteractive = true,
            ),
        )
        assertFalse(
            OsmatWorkOverlayManager.shouldOpenSessionWindow(
                hasExistingWindow = false,
                floatingSessionKey = WebViewRecoveryHelper.resolveRecoverySessionKey(null, "  ", "").orEmpty(),
                enabled = true,
                overlayPermissionGranted = true,
                keyguardLocked = false,
                fileChooserHidden = false,
                screenInteractive = true,
            ),
        )
    }

    @Test
    fun `floating browser origin check trusts currentMainFrameUrl before onPageStarted and rejects fallback or untrusted urls`() {
        val loopbackUrl = WebViewSecurityPolicy.buildLoopbackBootUrl(boundPort = 4391, loopbackToken = "tok-1")
        assertTrue(WebViewSecurityPolicy.isTrustedBridgeOrigin(null ?: loopbackUrl, 4391))
        assertFalse(WebViewSecurityPolicy.isTrustedBridgeOrigin(null ?: WebViewRecoveryHelper.FALLBACK_BASE_URL, 0))
        assertFalse(WebViewSecurityPolicy.isTrustedBridgeOrigin("https://untrusted.example/" ?: loopbackUrl, 4391))
    }

    @Test
    fun `initial overlay state preserves saved dock edge for both docked and expanded recovery`() {
        val leftExpanded = OsmatWorkOverlayView.resolveInitialOverlayState(
            initialDock = OsmatWorkOverlayView.Dock.LEFT,
            startExpanded = true,
        )
        assertEquals(OsmatWorkOverlayView.Dock.NONE, leftExpanded.dock)
        assertEquals(OsmatWorkOverlayView.Dock.LEFT, leftExpanded.visualEdge)
        assertEquals(0f, leftExpanded.collapseProgress)

        val leftDocked = OsmatWorkOverlayView.resolveInitialOverlayState(
            initialDock = OsmatWorkOverlayView.Dock.LEFT,
            startExpanded = false,
        )
        assertEquals(OsmatWorkOverlayView.Dock.LEFT, leftDocked.dock)
        assertEquals(OsmatWorkOverlayView.Dock.LEFT, leftDocked.visualEdge)
        assertEquals(1f, leftDocked.collapseProgress)

        val rightExpanded = OsmatWorkOverlayView.resolveInitialOverlayState(
            initialDock = OsmatWorkOverlayView.Dock.RIGHT,
            startExpanded = true,
        )
        assertEquals(OsmatWorkOverlayView.Dock.NONE, rightExpanded.dock)
        assertEquals(OsmatWorkOverlayView.Dock.RIGHT, rightExpanded.visualEdge)
        assertEquals(0f, rightExpanded.collapseProgress)

        val noneDocked = OsmatWorkOverlayView.resolveInitialOverlayState(
            initialDock = OsmatWorkOverlayView.Dock.NONE,
            startExpanded = false,
        )
        assertEquals(OsmatWorkOverlayView.Dock.RIGHT, noneDocked.dock)
        assertEquals(OsmatWorkOverlayView.Dock.RIGHT, noneDocked.visualEdge)
        assertEquals(1f, noneDocked.collapseProgress)
    }

    @Test
    fun `shouldDeferOverlayRecovery only defers on fallback reconnect actions in CREATED when immediate restore fails`() {
        val expanded = WebViewRecoveryHelper.OverlayRecoverySnapshot(hadOverlay = true, wasShowingOverlay = true)
        val docked = WebViewRecoveryHelper.OverlayRecoverySnapshot(hadOverlay = true, wasShowingOverlay = false)
        val absent = WebViewRecoveryHelper.OverlayRecoverySnapshot(hadOverlay = false, wasShowingOverlay = false)

        assertTrue(
            WebViewRecoveryHelper.shouldDeferOverlayRecovery(
                lifecycleState = Lifecycle.State.CREATED,
                snapshot = expanded,
                reopenedImmediately = false,
                loopbackAction = WebViewRecoveryHelper.LoopbackRecoveryAction.RENDER_FALLBACK_AND_BIND_SERVICE,
            ),
        )
        assertTrue(
            WebViewRecoveryHelper.shouldDeferOverlayRecovery(
                lifecycleState = Lifecycle.State.CREATED,
                snapshot = docked,
                reopenedImmediately = false,
                loopbackAction = WebViewRecoveryHelper.LoopbackRecoveryAction.RENDER_FALLBACK_AND_RESTART_SERVER,
            ),
        )

        assertFalse(
            WebViewRecoveryHelper.shouldDeferOverlayRecovery(
                lifecycleState = Lifecycle.State.CREATED,
                snapshot = expanded,
                reopenedImmediately = true,
                loopbackAction = WebViewRecoveryHelper.LoopbackRecoveryAction.RENDER_FALLBACK_AND_BIND_SERVICE,
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldDeferOverlayRecovery(
                lifecycleState = Lifecycle.State.CREATED,
                snapshot = expanded,
                reopenedImmediately = false,
                loopbackAction = WebViewRecoveryHelper.LoopbackRecoveryAction.LOAD_LIVE_TARGET,
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldDeferOverlayRecovery(
                lifecycleState = Lifecycle.State.CREATED,
                snapshot = expanded,
                reopenedImmediately = false,
                loopbackAction = WebViewRecoveryHelper.LoopbackRecoveryAction.RENDER_FALLBACK_ONLY,
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldDeferOverlayRecovery(
                lifecycleState = Lifecycle.State.CREATED,
                snapshot = absent,
                reopenedImmediately = false,
                loopbackAction = WebViewRecoveryHelper.LoopbackRecoveryAction.RENDER_FALLBACK_AND_BIND_SERVICE,
            ),
        )
        listOf(
            Lifecycle.State.STARTED,
            Lifecycle.State.RESUMED,
            Lifecycle.State.INITIALIZED,
            Lifecycle.State.DESTROYED,
        ).forEach { state ->
            assertFalse(
                "Must not defer in $state",
                WebViewRecoveryHelper.shouldDeferOverlayRecovery(
                    lifecycleState = state,
                    snapshot = expanded,
                    reopenedImmediately = false,
                    loopbackAction = WebViewRecoveryHelper.LoopbackRecoveryAction.RENDER_FALLBACK_AND_BIND_SERVICE,
                ),
            )
        }
    }

    @Test
    fun `floating browser origin helper handles FALLBACK_BASE_URL transition without weakening untrusted rejection`() {
        val liveUrl = WebViewSecurityPolicy.buildLoopbackBootUrl(boundPort = 4391, loopbackToken = "tok-live")

        // Immediately after loadWorkbenchSurface calls loadUrl(liveUrl), wv.url can still be FALLBACK_BASE_URL.
        assertEquals(
            liveUrl,
            WebViewRecoveryHelper.resolveFloatingBrowserOriginUrl(
                webViewUrl = WebViewRecoveryHelper.FALLBACK_BASE_URL,
                currentMainFrameUrl = liveUrl,
                loadedLoopbackPort = 4391,
            ),
        )
        assertTrue(
            WebViewRecoveryHelper.isTrustedFloatingBrowserOrigin(
                webViewUrl = WebViewRecoveryHelper.FALLBACK_BASE_URL,
                currentMainFrameUrl = liveUrl,
                loadedLoopbackPort = 4391,
            ),
        )

        // While still on fallback (loadedLoopbackPort == 0), origin remains untrusted.
        assertFalse(
            WebViewRecoveryHelper.isTrustedFloatingBrowserOrigin(
                webViewUrl = WebViewRecoveryHelper.FALLBACK_BASE_URL,
                currentMainFrameUrl = WebViewRecoveryHelper.FALLBACK_BASE_URL,
                loadedLoopbackPort = 0,
            ),
        )

        // Transitioning from fallback to an untrusted currentMainFrameUrl is still rejected.
        assertFalse(
            WebViewRecoveryHelper.isTrustedFloatingBrowserOrigin(
                webViewUrl = WebViewRecoveryHelper.FALLBACK_BASE_URL,
                currentMainFrameUrl = "https://untrusted.example/",
                loadedLoopbackPort = 4391,
            ),
        )

        // An active external URL or wrong loopback port on WebView is never bypassed by currentMainFrameUrl.
        assertFalse(
            WebViewRecoveryHelper.isTrustedFloatingBrowserOrigin(
                webViewUrl = "https://untrusted.example/",
                currentMainFrameUrl = liveUrl,
                loadedLoopbackPort = 4391,
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.isTrustedFloatingBrowserOrigin(
                webViewUrl = "http://127.0.0.1:9999/index.html",
                currentMainFrameUrl = liveUrl,
                loadedLoopbackPort = 4391,
            ),
        )

        // Fresh WebView before onPageStarted (url == null) and committed live loopback URL remain trusted.
        assertTrue(
            WebViewRecoveryHelper.isTrustedFloatingBrowserOrigin(
                webViewUrl = null,
                currentMainFrameUrl = liveUrl,
                loadedLoopbackPort = 4391,
            ),
        )
        assertTrue(
            WebViewRecoveryHelper.isTrustedFloatingBrowserOrigin(
                webViewUrl = liveUrl,
                currentMainFrameUrl = liveUrl,
                loadedLoopbackPort = 4391,
            ),
        )
        assertNull(
            WebViewRecoveryHelper.resolveFloatingBrowserOriginUrl(
                webViewUrl = null,
                currentMainFrameUrl = null,
                loadedLoopbackPort = 4391,
            ),
        )
    }

    @Test
    fun `expanded fallback then reconnect restores expanded overlay and resumes recreated WebView`() {
        seedDeferredRecovery(
            wasShowingOverlay = true,
            sessionKey = "ah:pc::sess-expanded",
            action = WebViewRecoveryHelper.LoopbackRecoveryAction.RENDER_FALLBACK_AND_BIND_SERVICE,
        )
        // Before reconnect, showingSession is false so recoverWebViewSurface pauses the recreated WebView.
        assertTrue(WebViewRecoveryHelper.shouldPauseRecoveredWebView(Lifecycle.State.CREATED, showingFloatingSession = false))

        var reopenedKey: String? = null
        var reopenedExpanded = false
        var showing = false
        var resumeCalls = 0
        val consumed = OsmatWorkOverlayManager.consumeDeferredRecovery(
            owner = null,
            lifecycleState = Lifecycle.State.CREATED,
            reopen = { key, expand ->
                reopenedKey = key
                reopenedExpanded = expand
                showing = expand
                true
            },
            isShowingSession = { showing },
            resumeWebView = { resumeCalls++ },
        )

        assertTrue(consumed)
        assertEquals("ah:pc::sess-expanded", reopenedKey)
        assertTrue(reopenedExpanded)
        assertEquals(1, resumeCalls)
        assertFalse(OsmatWorkOverlayManager.hasDeferredRecovery)

        // Subsequent reconnect is a one-shot no-op.
        assertFalse(
            OsmatWorkOverlayManager.consumeDeferredRecovery(
                owner = null,
                lifecycleState = Lifecycle.State.CREATED,
                reopen = { _, _ -> error("Must not reopen twice") },
                isShowingSession = { true },
                resumeWebView = { resumeCalls++ },
            ),
        )
        assertEquals(1, resumeCalls)
    }

    @Test
    fun `docked fallback then reconnect restores docked handle and keeps WebView paused`() {
        seedDeferredRecovery(
            wasShowingOverlay = false,
            sessionKey = "ah:pc::sess-docked",
            action = WebViewRecoveryHelper.LoopbackRecoveryAction.RENDER_FALLBACK_AND_RESTART_SERVER,
        )

        var reopenedKey: String? = null
        var reopenedExpanded = true
        var showing = false
        var resumeCalls = 0
        val consumed = OsmatWorkOverlayManager.consumeDeferredRecovery(
            owner = null,
            lifecycleState = Lifecycle.State.CREATED,
            reopen = { key, expand ->
                reopenedKey = key
                reopenedExpanded = expand
                showing = expand
                true
            },
            isShowingSession = { showing },
            resumeWebView = { resumeCalls++ },
        )

        assertTrue(consumed)
        assertEquals("ah:pc::sess-docked", reopenedKey)
        assertFalse(reopenedExpanded)
        assertEquals(0, resumeCalls)
        assertFalse(OsmatWorkOverlayManager.hasDeferredRecovery)
    }

    @Test
    fun `consumeDeferredRecovery drops pending snapshot when activity is no longer in CREATED`() {
        listOf(Lifecycle.State.STARTED, Lifecycle.State.RESUMED, Lifecycle.State.DESTROYED).forEach { state ->
            seedDeferredRecovery(wasShowingOverlay = true)
            var reopened = false
            var resumed = false
            val consumed = OsmatWorkOverlayManager.consumeDeferredRecovery(
                owner = null,
                lifecycleState = state,
                reopen = { _, _ ->
                    reopened = true
                    true
                },
                isShowingSession = { true },
                resumeWebView = { resumed = true },
            )
            assertFalse("Must not consume in $state", consumed)
            assertFalse(reopened)
            assertFalse(resumed)
            assertFalse(OsmatWorkOverlayManager.hasDeferredRecovery)
        }
    }

    @Test
    fun `invalidation triggers clear deferred recovery before reconnect`() {
        val ctx = fakeContext()

        // 1. onAppForegroundChanged(context, true)
        seedDeferredRecovery()
        OsmatWorkOverlayManager.onAppForegroundChanged(ctx, true)
        assertFalse(OsmatWorkOverlayManager.hasDeferredRecovery)

        // 2. onScreenInteractiveChanged(false) even when no live overlay window is open
        seedDeferredRecovery()
        OsmatWorkOverlayManager.onScreenInteractiveChanged(
            interactive = false,
            hasOverlay = { false },
            closeOverlay = {},
            pauseStoppedWebView = {},
            notifyRemote = {},
            abandonFileChooser = {},
        )
        assertFalse(OsmatWorkOverlayManager.hasDeferredRecovery)

        // 3. setEnabled(context, false)
        seedDeferredRecovery()
        OsmatWorkOverlayManager.setEnabled(ctx, false)
        assertFalse(OsmatWorkOverlayManager.hasDeferredRecovery)

        // 4. closeSessionWindow()
        seedDeferredRecovery()
        OsmatWorkOverlayManager.closeSessionWindow()
        assertFalse(OsmatWorkOverlayManager.hasDeferredRecovery)

        // 5. release()
        seedDeferredRecovery()
        OsmatWorkOverlayManager.release()
        assertFalse(OsmatWorkOverlayManager.hasDeferredRecovery)
    }

    @Test
    fun `restoreAfterRecovery does not retain deferred snapshot on immediate reopen or non-reconnect actions`() {
        val expanded = WebViewRecoveryHelper.OverlayRecoverySnapshot(hadOverlay = true, wasShowingOverlay = true)

        assertTrue(
            OsmatWorkOverlayManager.restoreAfterRecovery(
                owner = null,
                lifecycleState = Lifecycle.State.CREATED,
                snapshot = expanded,
                sessionKey = "ah:pc::sess-live",
                loopbackAction = WebViewRecoveryHelper.LoopbackRecoveryAction.RENDER_FALLBACK_AND_BIND_SERVICE,
                reopen = { _, _ -> true },
            ),
        )
        assertFalse(OsmatWorkOverlayManager.hasDeferredRecovery)

        listOf(
            WebViewRecoveryHelper.LoopbackRecoveryAction.LOAD_LIVE_TARGET,
            WebViewRecoveryHelper.LoopbackRecoveryAction.RENDER_FALLBACK_ONLY,
        ).forEach { action ->
            assertFalse(
                OsmatWorkOverlayManager.restoreAfterRecovery(
                    owner = null,
                    lifecycleState = Lifecycle.State.CREATED,
                    snapshot = expanded,
                    sessionKey = "ah:pc::sess-nodefer",
                    loopbackAction = action,
                    reopen = { _, _ -> false },
                ),
            )
            assertFalse("Must not retain deferred recovery for $action", OsmatWorkOverlayManager.hasDeferredRecovery)
        }
    }
}
