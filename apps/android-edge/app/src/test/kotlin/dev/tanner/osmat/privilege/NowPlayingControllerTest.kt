package dev.tanner.osmat.privilege

import android.content.ContextWrapper
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class NowPlayingControllerTest {
    private val controller = NowPlayingController(object : ContextWrapper(null) {
        override fun getPackageName() = "dev.tanner.osmat"
    })

    @Test
    fun toggleReachesPermissionCheckButUnknownActionIsRejected() {
        assertTrue(controller.dispatchTransportAction("play_pause").contains("NOTIFICATION_ACCESS_REQUIRED"))
        assertTrue(controller.dispatchTransportAction("unknown").contains("UNSUPPORTED_TRANSPORT_ACTION"))
    }

    @Test
    fun toggleUsesTheSelectedSessionsState() {
        assertEquals("pause", NowPlayingController.resolveTransportAction("play_pause", "playing"))
        assertEquals("pause", NowPlayingController.resolveTransportAction("play_pause", "buffering"))
        assertEquals("play", NowPlayingController.resolveTransportAction("play_pause", "paused"))
        assertEquals("play", NowPlayingController.resolveTransportAction("play_pause", "stopped"))
        assertEquals("pause", NowPlayingController.resolveTransportAction("pause", "paused"))
    }

    @Test
    fun seekRequiresAnExplicitNonNegativePosition() {
        assertTrue(controller.dispatchTransportAction("seek").contains("INVALID_SEEK_POSITION"))
        assertTrue(controller.dispatchTransportAction("seek", -1L).contains("INVALID_SEEK_POSITION"))
        assertTrue(controller.dispatchTransportAction("seek", 0L).contains("NOTIFICATION_ACCESS_REQUIRED"))
    }
}
