package dev.tanner.osmat

import dev.tanner.osmat.keepalive.OsmatNotificationHelper
import org.junit.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class NotificationPermissionResumeTransitionTest {

    @Test
    fun `steady-state resumes suppress both native push sync and WebView dispatch`() {
        assertFalse(OsmatNotificationHelper.shouldSyncPushOnPermissionTransition("granted", "granted"))
        assertFalse(OsmatNotificationHelper.shouldDispatchPermissionChange("granted", "granted"))

        assertFalse(OsmatNotificationHelper.shouldSyncPushOnPermissionTransition("prompt", "prompt"))
        assertFalse(OsmatNotificationHelper.shouldDispatchPermissionChange("prompt", "prompt"))

        assertFalse(OsmatNotificationHelper.shouldSyncPushOnPermissionTransition("blocked", "blocked"))
        assertFalse(OsmatNotificationHelper.shouldDispatchPermissionChange("blocked", "blocked"))
    }

    @Test
    fun `non-granted to granted transitions trigger both native push sync and WebView dispatch`() {
        assertTrue(OsmatNotificationHelper.shouldSyncPushOnPermissionTransition("prompt", "granted"))
        assertTrue(OsmatNotificationHelper.shouldDispatchPermissionChange("prompt", "granted"))

        assertTrue(OsmatNotificationHelper.shouldSyncPushOnPermissionTransition("blocked", "granted"))
        assertTrue(OsmatNotificationHelper.shouldDispatchPermissionChange("blocked", "granted"))

        assertTrue(OsmatNotificationHelper.shouldSyncPushOnPermissionTransition(null, "granted"))
        assertTrue(OsmatNotificationHelper.shouldDispatchPermissionChange(null, "granted"))
    }

    @Test
    fun `revocation and non-grant transitions dispatch to WebView without native push sync`() {
        assertFalse(OsmatNotificationHelper.shouldSyncPushOnPermissionTransition("granted", "blocked"))
        assertTrue(OsmatNotificationHelper.shouldDispatchPermissionChange("granted", "blocked"))

        assertFalse(OsmatNotificationHelper.shouldSyncPushOnPermissionTransition("granted", "prompt"))
        assertTrue(OsmatNotificationHelper.shouldDispatchPermissionChange("granted", "prompt"))

        assertFalse(OsmatNotificationHelper.shouldSyncPushOnPermissionTransition("prompt", "blocked"))
        assertTrue(OsmatNotificationHelper.shouldDispatchPermissionChange("prompt", "blocked"))

        assertFalse(OsmatNotificationHelper.shouldSyncPushOnPermissionTransition(null, "blocked"))
        assertTrue(OsmatNotificationHelper.shouldDispatchPermissionChange(null, "blocked"))
    }
}
