package dev.tanner.osmat

import android.net.Uri
import dev.tanner.osmat.keepalive.FloatingFileChooserCoordinator
import dev.tanner.osmat.keepalive.OsmatWorkOverlayManager
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Unit tests for Android floating-window file chooser lifecycle and exact-once ValueCallback delivery.
 * Author: Tanner
 */
class FloatingFileChooserCoordinatorTest {

    @Test
    fun `selection hides overlay, preserves uri order, restores overlay, and delivers callback exactly once`() {
        val overlayEvents = mutableListOf<Boolean>()
        val coordinator = FloatingFileChooserCoordinator(setOverlayHidden = overlayEvents::add)
        val deliveries = mutableListOf<Array<Uri>?>()

        val started = coordinator.startWithDeliver(
            deliver = { deliveries.add(it) },
            launchPicker = { assertTrue(coordinator.isActive) },
        )
        assertTrue(started)
        assertEquals(listOf(true), overlayEvents)

        val expected = listOf(Uri.EMPTY, Uri.EMPTY, Uri.EMPTY)
        coordinator.onResultUris(resultOk = true, uris = expected)

        assertFalse(coordinator.isActive)
        assertEquals(listOf(true, false), overlayEvents)
        assertEquals(1, deliveries.size)
        assertEquals(3, deliveries[0]?.size)

        // Duplicate result or resume/destroy afterwards must not re-deliver or double-restore.
        coordinator.onResultUris(resultOk = false, uris = emptyList())
        coordinator.onActivityResumed()
        coordinator.onDestroy()
        assertEquals(1, deliveries.size)
        assertEquals(listOf(true, false), overlayEvents)
    }

    @Test
    fun `cancel and empty selection restore overlay and deliver null once`() {
        val overlayEvents = mutableListOf<Boolean>()
        val coordinator = FloatingFileChooserCoordinator(setOverlayHidden = overlayEvents::add)
        val deliveries = mutableListOf<Array<Uri>?>()

        coordinator.startWithDeliver(deliver = deliveries::add, launchPicker = {})
        coordinator.onResultUris(resultOk = false, uris = emptyList())

        assertFalse(coordinator.isActive)
        assertEquals(listOf(true, false), overlayEvents)
        assertEquals(1, deliveries.size)
        assertNull(deliveries[0])
    }

    @Test
    fun `launch failure immediately restores overlay and settles callback with null once`() {
        val overlayEvents = mutableListOf<Boolean>()
        val coordinator = FloatingFileChooserCoordinator(setOverlayHidden = overlayEvents::add)
        val deliveries = mutableListOf<Array<Uri>?>()

        val handled = coordinator.startWithDeliver(
            deliver = deliveries::add,
            launchPicker = { throw SecurityException("picker denied") },
        )

        assertTrue(handled)
        assertFalse(coordinator.isActive)
        assertEquals(listOf(true, false), overlayEvents)
        assertEquals(1, deliveries.size)
        assertNull(deliveries[0])
    }

    @Test
    fun `re-entrant chooser settles previous callback once without flickering overlay`() {
        val overlayEvents = mutableListOf<Boolean>()
        val coordinator = FloatingFileChooserCoordinator(setOverlayHidden = overlayEvents::add)
        val firstDeliveries = mutableListOf<Array<Uri>?>()
        val secondDeliveries = mutableListOf<Array<Uri>?>()

        coordinator.startWithDeliver(deliver = firstDeliveries::add, launchPicker = {})
        coordinator.startWithDeliver(deliver = secondDeliveries::add, launchPicker = {})

        assertEquals(1, firstDeliveries.size)
        assertNull(firstDeliveries[0])
        assertEquals(listOf(true), overlayEvents)
        assertTrue(coordinator.isActive)

        coordinator.onResultUris(resultOk = true, uris = listOf(Uri.EMPTY))
        assertEquals(1, secondDeliveries.size)
        assertEquals(1, secondDeliveries[0]?.size)
        assertEquals(listOf(true, false), overlayEvents)
        assertFalse(coordinator.isActive)
    }

    @Test
    fun `resume without result and destroy both restore overlay and settle callback once`() {
        val overlayEvents = mutableListOf<Boolean>()
        val coordinator = FloatingFileChooserCoordinator(setOverlayHidden = overlayEvents::add)
        val resumeDeliveries = mutableListOf<Array<Uri>?>()

        coordinator.startWithDeliver(deliver = resumeDeliveries::add, launchPicker = {})
        coordinator.onActivityResumed()
        assertFalse(coordinator.isActive)
        assertEquals(listOf(true, false), overlayEvents)
        assertEquals(1, resumeDeliveries.size)
        assertNull(resumeDeliveries[0])

        val destroyDeliveries = mutableListOf<Array<Uri>?>()
        coordinator.startWithDeliver(deliver = destroyDeliveries::add, launchPicker = {})
        coordinator.onDestroy()
        assertFalse(coordinator.isActive)
        assertEquals(listOf(true, false, true, false), overlayEvents)
        assertEquals(1, destroyDeliveries.size)
        assertNull(destroyDeliveries[0])
    }

    @Test
    fun `null callback returns false without hiding overlay`() {
        val overlayEvents = mutableListOf<Boolean>()
        val coordinator = FloatingFileChooserCoordinator(setOverlayHidden = overlayEvents::add)

        assertFalse(coordinator.start(null) { error("must not launch") })
        assertTrue(overlayEvents.isEmpty())
        assertFalse(coordinator.isActive)
    }

    @Test
    fun `overlay manager tracks file chooser hidden flag cleanly`() {
        OsmatWorkOverlayManager.setFileChooserHidden(false)
        assertFalse(OsmatWorkOverlayManager.isOverlayHiddenNow())
        OsmatWorkOverlayManager.setFileChooserHidden(true)
        assertTrue(OsmatWorkOverlayManager.isOverlayHiddenNow())
        OsmatWorkOverlayManager.setFileChooserHidden(false)
        assertFalse(OsmatWorkOverlayManager.isOverlayHiddenNow())
    }
}
