package dev.tanner.osmat

import dev.tanner.osmat.keepalive.OsmatNotificationHelper
import dev.tanner.osmat.keepalive.OsmatWorkOverlayManager
import dev.tanner.osmat.keepalive.OsmatWorkOverlayView
import dev.tanner.osmat.keepalive.OsmatWorkOverlayView.Dock
import dev.tanner.osmat.keepalive.WebViewRecoveryHelper
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Unit tests for Home initial collapsed overlay state, physical edge-flush docking,
 * gesture disambiguation, interruptible transitions, and IME/orientation clamping.
 * Author: Tanner
 */
class WorkOverlayGesturesAndDockTest {

    @Test
    fun `home overlay only opens when enabled with an active session, permission, and unlocked screen`() {
        assertTrue(
            OsmatWorkOverlayManager.shouldOpenSessionWindow(
                hasExistingWindow = false,
                floatingSessionKey = "local:s1",
                enabled = true,
                overlayPermissionGranted = true,
                keyguardLocked = false,
            ),
        )
        assertFalse(
            OsmatWorkOverlayManager.shouldOpenSessionWindow(
                hasExistingWindow = false,
                floatingSessionKey = "",
                enabled = true,
                overlayPermissionGranted = true,
                keyguardLocked = false,
            ),
        )
        assertFalse(
            OsmatWorkOverlayManager.shouldOpenSessionWindow(
                hasExistingWindow = false,
                floatingSessionKey = "   ",
                enabled = true,
                overlayPermissionGranted = true,
                keyguardLocked = false,
            ),
        )
        assertFalse(
            OsmatWorkOverlayManager.shouldOpenSessionWindow(
                hasExistingWindow = false,
                floatingSessionKey = "ah:pc::s1",
                enabled = false,
                overlayPermissionGranted = true,
                keyguardLocked = false,
            ),
        )
        assertFalse(
            OsmatWorkOverlayManager.shouldOpenSessionWindow(
                hasExistingWindow = false,
                floatingSessionKey = "ah:pc::s1",
                enabled = true,
                overlayPermissionGranted = false,
                keyguardLocked = false,
            ),
        )
        assertFalse(
            OsmatWorkOverlayManager.shouldOpenSessionWindow(
                hasExistingWindow = false,
                floatingSessionKey = "ah:pc::s1",
                enabled = true,
                overlayPermissionGranted = true,
                keyguardLocked = true,
            ),
        )
        assertFalse(
            OsmatWorkOverlayManager.shouldOpenSessionWindow(
                hasExistingWindow = true,
                floatingSessionKey = "ah:pc::s1",
                enabled = true,
                overlayPermissionGranted = true,
                keyguardLocked = false,
            ),
        )
    }

    @Test
    fun `tucked handle stays flush with physical left and right edges even under cutout insets with zero transparent slack`() {
        // Simulate a 1080x2400 screen with panel inset inside safe area (e.g. ~14% left offset = 150px)
        val leftTucked = OsmatWorkOverlayView.computeWindowFrame(
            displayLeft = 0,
            displayRight = 1080,
            safeTop = 110,
            safeBottom = 2280,
            panelLeft = 150,
            panelTop = 420,
            panelWidth = 780,
            panelHeight = 1200,
            handleWidth = 108,
            handleHeight = 180,
            handleTop = 930,
            dock = Dock.LEFT,
            visualEdge = Dock.LEFT,
            animating = false,
        )
        assertEquals(0, leftTucked.x)
        assertEquals(930, leftTucked.y)
        assertEquals(108, leftTucked.width)
        assertEquals(180, leftTucked.height)
        assertFalse(leftTucked.handleOnRight)
        assertFalse(leftTucked.contentVisible)
        assertTrue(leftTucked.handleVisible)

        val rightTucked = OsmatWorkOverlayView.computeWindowFrame(
            displayLeft = 0,
            displayRight = 1080,
            safeTop = 110,
            safeBottom = 2280,
            panelLeft = 150,
            panelTop = 420,
            panelWidth = 780,
            panelHeight = 1200,
            handleWidth = 108,
            handleHeight = 180,
            handleTop = 930,
            dock = Dock.RIGHT,
            visualEdge = Dock.RIGHT,
            animating = false,
        )
        assertEquals(1080 - 108, rightTucked.x)
        assertEquals(930, rightTucked.y)
        assertEquals(108, rightTucked.width)
        assertEquals(180, rightTucked.height)
        assertTrue(rightTucked.handleOnRight)
        assertFalse(rightTucked.contentVisible)
        assertTrue(rightTucked.handleVisible)

        // Settled expanded frame has exact panel dimensions and hides handle
        val expanded = OsmatWorkOverlayView.computeWindowFrame(
            displayLeft = 0,
            displayRight = 1080,
            safeTop = 110,
            safeBottom = 2280,
            panelLeft = 150,
            panelTop = 420,
            panelWidth = 780,
            panelHeight = 1200,
            handleWidth = 108,
            handleHeight = 180,
            handleTop = 930,
            dock = Dock.NONE,
            visualEdge = Dock.RIGHT,
            animating = false,
        )
        assertEquals(150, expanded.x)
        assertEquals(420, expanded.y)
        assertEquals(780, expanded.width)
        assertEquals(1200, expanded.height)
        assertEquals(0, expanded.contentLeftMargin)
        assertTrue(expanded.contentVisible)
        assertFalse(expanded.handleVisible)
    }

    @Test
    fun `animating frame aligns handle top margin without vertical jump at top or bottom edges`() {
        val animatingLeft = OsmatWorkOverlayView.computeWindowFrame(
            displayLeft = 0,
            displayRight = 1080,
            safeTop = 110,
            safeBottom = 2280,
            panelLeft = 150,
            panelTop = 110,
            panelWidth = 780,
            panelHeight = 1200,
            handleWidth = 108,
            handleHeight = 180,
            handleTop = 110,
            dock = Dock.LEFT,
            visualEdge = Dock.LEFT,
            animating = true,
        )
        assertEquals(0, animatingLeft.x)
        assertEquals(110, animatingLeft.y)
        assertEquals(150 + 780, animatingLeft.width)
        assertEquals(1200, animatingLeft.height)
        assertEquals(150, animatingLeft.contentLeftMargin)
        assertEquals(0, animatingLeft.handleTopMargin)
        assertTrue(animatingLeft.contentVisible)
        assertTrue(animatingLeft.handleVisible)
        assertFalse(animatingLeft.handleOnRight)
    }

    @Test
    fun `vertical and outward handle drags stay docked while inward horizontal drags expand`() {
        // Vertical drag along left edge with slight inward drift must stay LEFT
        assertEquals(Dock.LEFT, OsmatWorkOverlayView.resolveDock(0, 108, 1080, 16, dx = 24, current = Dock.LEFT, dy = 260))
        // Outward drag on left edge must stay LEFT
        assertEquals(Dock.LEFT, OsmatWorkOverlayView.resolveDock(0, 108, 1080, 16, dx = -40, current = Dock.LEFT, dy = 0))
        // Intentional inward horizontal drag on left edge expands
        assertEquals(Dock.NONE, OsmatWorkOverlayView.resolveDock(0, 108, 1080, 16, dx = 64, current = Dock.LEFT, dy = 12))

        // Vertical drag along right edge with slight inward drift must stay RIGHT
        assertEquals(Dock.RIGHT, OsmatWorkOverlayView.resolveDock(972, 108, 1080, 16, dx = -24, current = Dock.RIGHT, dy = -260))
        // Outward drag on right edge must stay RIGHT
        assertEquals(Dock.RIGHT, OsmatWorkOverlayView.resolveDock(972, 108, 1080, 16, dx = 40, current = Dock.RIGHT, dy = 0))
        // Intentional inward horizontal drag on right edge expands
        assertEquals(Dock.NONE, OsmatWorkOverlayView.resolveDock(972, 108, 1080, 16, dx = -64, current = Dock.RIGHT, dy = 10))
    }

    @Test
    fun `moving the panel vertically near either edge and small horizontal slips do not tuck it`() {
        assertEquals(Dock.NONE, OsmatWorkOverlayView.resolveDock(0, 960, 1080, 16, -55, Dock.NONE, 280))
        assertEquals(Dock.NONE, OsmatWorkOverlayView.resolveDock(120, 960, 1080, 16, 55, Dock.NONE, -280))
        assertEquals(Dock.NONE, OsmatWorkOverlayView.resolveDock(0, 960, 1080, 16, -24, Dock.NONE, 0))
        assertEquals(Dock.RIGHT, OsmatWorkOverlayView.resolveDock(120, 960, 1080, 16, 105, Dock.NONE, -12))
    }

    @Test
    fun `collapse target preserves preferred edge near center and picks nearest edge when dragged`() {
        assertEquals(Dock.RIGHT, OsmatWorkOverlayView.resolveCollapseDock(539, 540, 16, Dock.RIGHT))
        assertEquals(Dock.LEFT, OsmatWorkOverlayView.resolveCollapseDock(541, 540, 16, Dock.LEFT))
        assertEquals(Dock.LEFT, OsmatWorkOverlayView.resolveCollapseDock(400, 540, 16, Dock.RIGHT))
        assertEquals(Dock.RIGHT, OsmatWorkOverlayView.resolveCollapseDock(680, 540, 16, Dock.LEFT))
    }

    @Test
    fun `interruptible transitions reverse smoothly from current progress without flash-back`() {
        // Mid-collapse to RIGHT at 0.6 -> user taps handle to expand
        val reverseExpand = OsmatWorkOverlayView.computeInterruptibleTransition(
            currentDock = Dock.RIGHT,
            nextDock = Dock.NONE,
            currentEdge = Dock.RIGHT,
            currentProgress = 0.6f,
        )
        assertNotNull(reverseExpand)
        assertEquals(Dock.NONE, reverseExpand.nextDock)
        assertEquals(Dock.RIGHT, reverseExpand.visualEdge)
        assertTrue(reverseExpand.opening)
        assertEquals(0.6f, reverseExpand.startProgress)
        assertEquals(0f, reverseExpand.targetProgress)
        assertEquals(156L, reverseExpand.durationMs)

        // Mid-expand from LEFT at 0.35 -> user taps collapse
        val reverseCollapse = OsmatWorkOverlayView.computeInterruptibleTransition(
            currentDock = Dock.NONE,
            nextDock = Dock.LEFT,
            currentEdge = Dock.LEFT,
            currentProgress = 0.35f,
        )
        assertNotNull(reverseCollapse)
        assertEquals(Dock.LEFT, reverseCollapse.nextDock)
        assertEquals(Dock.LEFT, reverseCollapse.visualEdge)
        assertFalse(reverseCollapse.opening)
        assertEquals(0.35f, reverseCollapse.startProgress)
        assertEquals(1f, reverseCollapse.targetProgress)
        assertEquals(169L, reverseCollapse.durationMs)

        // Duplicate target is a no-op
        assertNull(
            OsmatWorkOverlayView.computeInterruptibleTransition(
                currentDock = Dock.LEFT,
                nextDock = Dock.LEFT,
                currentEdge = Dock.LEFT,
                currentProgress = 1f,
            ),
        )
    }

    @Test
    fun `ime adjustment lifts expanded panel before padding and restores cleanly on dismiss`() {
        // Panel at y=800..2000, IME overlaps bottom by 500px -> keyboardTop = 1500 -> lift to 300 with 0 overlap
        val (liftedTop, liftedOverlap) = OsmatWorkOverlayView.computeImeAdjustment(
            panelTop = 800,
            panelHeight = 1200,
            safeTop = 100,
            safeBottom = 2280,
            windowY = 800,
            windowHeight = 1200,
            imeBottomInset = 500,
        )
        assertEquals(300, liftedTop)
        assertEquals(0, liftedOverlap)

        // Landscape small height: keyboardTop = 700, safeTop = 80, panelHeight = 800 -> lift to 80, overlap = 180
        val (clampedTop, clampedOverlap) = OsmatWorkOverlayView.computeImeAdjustment(
            panelTop = 200,
            panelHeight = 800,
            safeTop = 80,
            safeBottom = 1000,
            windowY = 200,
            windowHeight = 800,
            imeBottomInset = 300,
        )
        assertEquals(80, clampedTop)
        assertEquals(180, clampedOverlap)

        // IME dismissed -> restores original panelTop and 0 overlap
        val (restoredTop, restoredOverlap) = OsmatWorkOverlayView.computeImeAdjustment(
            panelTop = 800,
            panelHeight = 1200,
            safeTop = 100,
            safeBottom = 2280,
            windowY = 300,
            windowHeight = 1200,
            imeBottomInset = 0,
        )
        assertEquals(800, restoredTop)
        assertEquals(0, restoredOverlap)

        // Landscape rotation clamps handle Y inside smaller vertical safe bounds
        assertEquals(820, OsmatWorkOverlayView.clampHandleTop(1800, 180, safeTop = 80, safeBottom = 1000))
        assertEquals(80, OsmatWorkOverlayView.clampHandleTop(10, 180, safeTop = 80, safeBottom = 1000))
    }

    @Test
    fun `visible zero-inset IME clears stale bottom padding without dropping lifted window`() {
        val visibleZeroInset = OsmatWorkOverlayView.resolveImeInsetAction(
            panelTop = 800,
            panelHeight = 1200,
            safeTop = 100,
            safeBottom = 2280,
            windowY = 300,
            windowHeight = 1200,
            imeBottomInset = 0,
            imeVisible = true,
        )
        assertEquals(300, visibleZeroInset.targetY)
        assertEquals(0, visibleZeroInset.bottomPadding)

        // When IME actually dismisses (imeVisible = false, imeBottomInset = 0), resting panelTop restores
        val hiddenIme = OsmatWorkOverlayView.resolveImeInsetAction(
            panelTop = 800,
            panelHeight = 1200,
            safeTop = 100,
            safeBottom = 2280,
            windowY = 300,
            windowHeight = 1200,
            imeBottomInset = 0,
            imeVisible = false,
        )
        assertEquals(800, hiddenIme.targetY)
        assertEquals(0, hiddenIme.bottomPadding)

        // Active IME overlap still delegates to computeImeAdjustment
        val landscapeOverlap = OsmatWorkOverlayView.resolveImeInsetAction(
            panelTop = 200,
            panelHeight = 800,
            safeTop = 80,
            safeBottom = 1000,
            windowY = 200,
            windowHeight = 800,
            imeBottomInset = 300,
            imeVisible = true,
        )
        assertEquals(80, landscapeOverlap.targetY)
        assertEquals(180, landscapeOverlap.bottomPadding)
    }

    @Test
    fun `rotation and drag release only request insets when expanded and attached`() {
        assertTrue(OsmatWorkOverlayView.shouldRequestInsetsForDock(Dock.NONE, attachedToWindow = true))
        assertFalse(OsmatWorkOverlayView.shouldRequestInsetsForDock(Dock.NONE, attachedToWindow = false))
        assertFalse(OsmatWorkOverlayView.shouldRequestInsetsForDock(Dock.LEFT, attachedToWindow = true))
        assertFalse(OsmatWorkOverlayView.shouldRequestInsetsForDock(Dock.RIGHT, attachedToWindow = true))
    }

    @Test
    fun `horizontal drag while IME-lifted preserves resting panel top and vertical drag updates both within safe bounds`() {
        // Horizontal drag with slight vertical tremor within slop while lifted (windowY = 300, resting panelTop = 800)
        val horizontalWhileLifted = OsmatWorkOverlayView.resolveDragCoordinates(
            startWindowX = 150,
            startWindowY = 300,
            startPanelTop = 800,
            dx = 120,
            dy = 10,
            slop = 16,
            panelWidth = 780,
            panelHeight = 1200,
            safeLeft = 0,
            safeTop = 100,
            safeRight = 1080,
            safeBottom = 2280,
        )
        assertEquals(270, horizontalWhileLifted.panelLeft)
        assertEquals(800, horizontalWhileLifted.panelTop)
        assertEquals(300, horizontalWhileLifted.windowY)

        // Intentional vertical drag while lifted updates both coordinates cleanly within safeBounds
        val verticalWhileLifted = OsmatWorkOverlayView.resolveDragCoordinates(
            startWindowX = 150,
            startWindowY = 300,
            startPanelTop = 800,
            dx = 40,
            dy = -120,
            slop = 16,
            panelWidth = 780,
            panelHeight = 1200,
            safeLeft = 0,
            safeTop = 100,
            safeRight = 1080,
            safeBottom = 2280,
        )
        assertEquals(190, verticalWhileLifted.panelLeft)
        assertEquals(180, verticalWhileLifted.panelTop)
        assertEquals(180, verticalWhileLifted.windowY)

        // Vertical drag past top/bottom bounds clamps cleanly inside safeBounds
        val clampedTopDrag = OsmatWorkOverlayView.resolveDragCoordinates(
            startWindowX = 150,
            startWindowY = 300,
            startPanelTop = 800,
            dx = -500,
            dy = -500,
            slop = 16,
            panelWidth = 780,
            panelHeight = 1200,
            safeLeft = 0,
            safeTop = 100,
            safeRight = 1080,
            safeBottom = 2280,
        )
        assertEquals(0, clampedTopDrag.panelLeft)
        assertEquals(100, clampedTopDrag.panelTop)
        assertEquals(100, clampedTopDrag.windowY)

        // Non-lifted drag updates both coordinates together including small vertical offsets
        val restingDrag = OsmatWorkOverlayView.resolveDragCoordinates(
            startWindowX = 150,
            startWindowY = 800,
            startPanelTop = 800,
            dx = 60,
            dy = 12,
            slop = 16,
            panelWidth = 780,
            panelHeight = 1200,
            safeLeft = 0,
            safeTop = 100,
            safeRight = 1080,
            safeBottom = 2280,
        )
        assertEquals(210, restingDrag.panelLeft)
        assertEquals(812, restingDrag.panelTop)
        assertEquals(812, restingDrag.windowY)
    }

    @Test
    fun `keyboard dismissal helper clears focus, hides IME, and resets bottom padding in order`() {
        val steps = mutableListOf<String>()
        OsmatWorkOverlayView.runDismissImeAndResetPadding(
            clearFocus = { steps.add("clearFocus") },
            hideSoftInput = { steps.add("hideSoftInput") },
            resetPadding = { steps.add("resetPadding") },
        )
        assertEquals(listOf("clearFocus", "hideSoftInput", "resetPadding"), steps)
    }

    @Test
    fun `file chooser hidden blocks reopening overlay while preserving dock edge normalization`() {
        OsmatWorkOverlayManager.setFileChooserHidden(false)
        assertFalse(OsmatWorkOverlayManager.isOverlayHiddenNow())

        // While system file chooser is active, onStop must not reopen the session window.
        OsmatWorkOverlayManager.setFileChooserHidden(true)
        assertTrue(OsmatWorkOverlayManager.isOverlayHiddenNow())
        assertFalse(
            OsmatWorkOverlayManager.shouldOpenSessionWindow(
                hasExistingWindow = false,
                floatingSessionKey = "ah:pc::s1",
                enabled = true,
                overlayPermissionGranted = true,
                keyguardLocked = false,
                fileChooserHidden = OsmatWorkOverlayManager.isOverlayHiddenNow(),
            ),
        )

        // After picker settles/cancels, reopening is allowed again and remembered edge normalizes cleanly.
        OsmatWorkOverlayManager.setFileChooserHidden(false)
        assertFalse(OsmatWorkOverlayManager.isOverlayHiddenNow())
        assertTrue(
            OsmatWorkOverlayManager.shouldOpenSessionWindow(
                hasExistingWindow = false,
                floatingSessionKey = "ah:pc::s1",
                enabled = true,
                overlayPermissionGranted = true,
                keyguardLocked = false,
                fileChooserHidden = OsmatWorkOverlayManager.isOverlayHiddenNow(),
            ),
        )
        assertEquals(Dock.LEFT, OsmatWorkOverlayManager.resolveInitialDockEdge(Dock.LEFT))
        assertEquals(Dock.RIGHT, OsmatWorkOverlayManager.resolveInitialDockEdge(Dock.RIGHT))
        assertEquals(Dock.RIGHT, OsmatWorkOverlayManager.resolveInitialDockEdge(Dock.NONE))
    }

    @Test
    fun `navigation keeps the selected session but only a visible chat suppresses its alerts`() {
        val prevVisible = OsmatNotificationHelper.isForegroundVisible
        val prevActive = OsmatNotificationHelper.activeSessionKey
        val prevChat = OsmatNotificationHelper.visibleSessionKey
        val prevScreenProvider = OsmatNotificationHelper.screenInteractiveProvider
        try {
            OsmatNotificationHelper.isForegroundVisible = true
            OsmatNotificationHelper.screenInteractiveProvider = { true }
            OsmatNotificationHelper.activeSessionKey = "ah:pc-1::hub-9"

            // (1) Floating window entry remains strictly gated on floatingSessionKey even when activeSessionKey is set.
            assertFalse(
                OsmatWorkOverlayManager.shouldOpenSessionWindow(
                    hasExistingWindow = false,
                    floatingSessionKey = "",
                    enabled = true,
                    overlayPermissionGranted = true,
                    keyguardLocked = false,
                ),
            )

            // (2) Handle key resolution and remote visibility use activeSessionKey when floatingSessionKey is blank.
            assertEquals(
                "ah:pc-1::hub-9",
                OsmatWorkOverlayManager.resolveActiveSessionKey(
                    activeSessionKey = "ah:pc-1::hub-9",
                    floatingSessionKey = "",
                ),
            )
            assertEquals(
                "local:s2",
                OsmatWorkOverlayManager.resolveActiveSessionKey(
                    activeSessionKey = "   ",
                    floatingSessionKey = "local:s2",
                ),
            )
            assertTrue(
                OsmatWorkOverlayManager.isRemoteWorkVisible(
                    showingSession = true,
                    activeSessionKey = "ah:pc-1::hub-9",
                    floatingSessionKey = "",
                    runnerId = "pc-1",
                    hubSessionId = "hub-9",
                ),
            )
            assertFalse(
                OsmatWorkOverlayManager.isRemoteWorkVisible(
                    showingSession = false,
                    activeSessionKey = "ah:pc-1::hub-9",
                    floatingSessionKey = "",
                    runnerId = "pc-1",
                    hubSessionId = "hub-9",
                ),
            )

            val activeAfterClear = OsmatAndroidBridge.resolveMirroredActiveSessionKey(
                currentActiveSessionKey = OsmatNotificationHelper.activeSessionKey,
                floatingSessionKey = "",
                explicitActiveSessionSync = true,
            )
            assertEquals("ah:pc-1::hub-9", activeAfterClear)
            OsmatNotificationHelper.activeSessionKey = activeAfterClear
            OsmatNotificationHelper.visibleSessionKey = ""
            assertFalse(OsmatNotificationHelper.isSessionInForeground("ah:pc-1::hub-9"))
            OsmatNotificationHelper.visibleSessionKey = activeAfterClear
            assertTrue(OsmatNotificationHelper.isSessionInForeground("ah:pc-1::hub-9"))
            assertFalse(OsmatNotificationHelper.isSessionInForeground("ah:pc-1::hub-10"))
            OsmatNotificationHelper.screenInteractiveProvider = { false }
            assertFalse(OsmatNotificationHelper.isSessionInForeground("ah:pc-1::hub-9"))

            // (4) WebView recovery restores activeSessionKey when floatingSessionKey is blank.
            assertEquals(
                "ah:pc-1::hub-9",
                WebViewRecoveryHelper.resolveRecoverySessionKey(
                    pendingDeepLinkSessionKey = null,
                    floatingSessionKey = "",
                    activeSessionKey = OsmatNotificationHelper.activeSessionKey,
                ),
            )

            // (5) Legacy web bundles that only call setFloatingSessionKey still mirror into activeSessionKey.
            assertEquals(
                "local:legacy-1",
                OsmatAndroidBridge.resolveMirroredActiveSessionKey(
                    currentActiveSessionKey = "",
                    floatingSessionKey = "  local:legacy-1  ",
                    explicitActiveSessionSync = false,
                ),
            )
            assertEquals(
                "",
                OsmatAndroidBridge.resolveMirroredActiveSessionKey(
                    currentActiveSessionKey = "local:legacy-1",
                    floatingSessionKey = "",
                    explicitActiveSessionSync = false,
                ),
            )
        } finally {
            OsmatNotificationHelper.isForegroundVisible = prevVisible
            OsmatNotificationHelper.activeSessionKey = prevActive
            OsmatNotificationHelper.visibleSessionKey = prevChat
            OsmatNotificationHelper.screenInteractiveProvider = prevScreenProvider
        }
    }

    @Test
    fun `landscape overlay panel and tucked handle adapt dimensions and respect side cutout safe bounds`() {
        val density = 3f
        // Landscape 2400x1080 with left camera cutout (120px) and right nav bar (96px) -> safeW=2184, safeH=960
        val (landW, landH) = OsmatWorkOverlayView.resolvePanelDimensions(2184, 960, density)
        assertEquals(1223, landW) // 56% of 2184px = 1223px (~408dp, within 340dp..460dp)
        assertEquals(912, landH) // 960 - 16dp (48px)
        val (portW, portH) = OsmatWorkOverlayView.resolvePanelDimensions(1080, 2170, density)
        assertEquals(912, portW) // 304dp * 3
        assertEquals(1704, portH) // 568dp * 3

        val (landHandleW, landHandleH) = OsmatWorkOverlayView.resolveHandleDimensions(2184, 960, density)
        assertEquals(84, landHandleW) // 28dp * 3
        assertEquals(144, landHandleH) // min(48dp*3=144, 24%*960=230)
        val (_, tinyHandleH) = OsmatWorkOverlayView.resolveHandleDimensions(1200, 400, density)
        assertEquals(108, tinyHandleH) // clamped at 36dp * 3

        val leftTuckedLandscape = OsmatWorkOverlayView.computeWindowFrame(
            displayLeft = 0,
            displayRight = 2400,
            safeTop = 72,
            safeBottom = 1032,
            panelLeft = 300,
            panelTop = 96,
            panelWidth = landW,
            panelHeight = landH,
            handleWidth = landHandleW,
            handleHeight = landHandleH,
            handleTop = 400,
            dock = Dock.LEFT,
            visualEdge = Dock.LEFT,
            animating = false,
            safeLeft = 120,
            safeRight = 2304,
        )
        assertEquals(120, leftTuckedLandscape.x)
        assertEquals(landHandleW, leftTuckedLandscape.width)
        assertEquals(landHandleH, leftTuckedLandscape.height)

        val rightTuckedLandscape = OsmatWorkOverlayView.computeWindowFrame(
            displayLeft = 0,
            displayRight = 2400,
            safeTop = 72,
            safeBottom = 1032,
            panelLeft = 300,
            panelTop = 96,
            panelWidth = landW,
            panelHeight = landH,
            handleWidth = landHandleW,
            handleHeight = landHandleH,
            handleTop = 400,
            dock = Dock.RIGHT,
            visualEdge = Dock.RIGHT,
            animating = false,
            safeLeft = 120,
            safeRight = 2304,
        )
        assertEquals(2304 - landHandleW, rightTuckedLandscape.x)
        assertTrue(rightTuckedLandscape.handleOnRight)
    }
}
