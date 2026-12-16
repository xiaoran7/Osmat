package dev.tanner.osmat.push

import android.util.Log
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/**
 * Osmat Firebase Cloud Messaging receiver (`OsmatFirebaseMessagingService`).
 * - Delivers WeChat-style non-persistent heads-up push alerts on `osmat_alerts_v3` without
 *   requiring an ongoing status-bar keepalive notification.
 * - Handles both Osmat native pushes and AgentHub Gateway v2.8.65+ Remote FCM data-only payloads
 *   (including `cancel_approval` / `cancel_question` clearing and `event_id` deduplication).
 *
 * Author: Tanner
 */
class OsmatFirebaseMessagingService : FirebaseMessagingService() {

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        OsmatPushManager.onTokenUpdated(applicationContext, token)
        Log.i(TAG, "Updated FCM token (${OsmatPushManager.maskToken(token)})")
    }

    override fun onMessageReceived(message: RemoteMessage) {
        super.onMessageReceived(message)
        AgentHubFcmPayloadHandler.handleIncoming(
            context = applicationContext,
            data = message.data,
            fallbackTitle = message.notification?.title,
            fallbackBody = message.notification?.body,
            sentAtMs = message.sentTime,
        )
    }

    companion object {
        private const val TAG = "OsmatFcmService"
    }
}
