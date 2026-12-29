package dev.tanner.osmat.keepalive

import android.content.Intent
import android.webkit.WebView
import dev.tanner.osmat.MainActivity
import java.lang.ref.WeakReference
import java.util.concurrent.atomic.AtomicReference

/**
 * Account-fencing and origin-guard helper for Android notification deep links.
 * Keeps process-wide deep-link reset hooks, history-launch filtering, and trusted-origin
 * JS dispatch checks decoupled from [MainActivity].
 *
 * Author: Tanner
 */
internal object DeepLinkAccountFence {

    private data class ResetHook(
        val owner: WeakReference<Any>,
        val onReset: () -> Unit,
    )

    private val resetHookRef = AtomicReference<ResetHook?>(null)

    fun registerResetHook(owner: Any, onReset: () -> Unit) {
        resetHookRef.set(ResetHook(WeakReference(owner), onReset))
    }

    fun unregisterResetHook(owner: Any) {
        while (true) {
            val current = resetHookRef.get() ?: return
            if (current.owner.get() !== owner) return
            if (resetHookRef.compareAndSet(current, null)) return
        }
    }

    fun attachActivity(activity: MainActivity) {
        val ref = WeakReference(activity)
        registerResetHook(activity) {
            ref.get()?.let {
                it.pendingDeepLinkSessionKey = null
                it.floatingSessionKey = ""
            }
        }
    }

    fun detachActivity(activity: MainActivity) {
        unregisterResetHook(activity)
    }

    fun resetForAccountSwitch() {
        OsmatNotificationHelper.activeSessionKey = ""
        OsmatNotificationHelper.visibleSessionKey = null
        resetHookRef.get()?.onReset?.invoke()
    }

    fun isLaunchedFromHistory(intentFlags: Int): Boolean =
        (intentFlags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0

    fun captureSessionKey(
        intentFlags: Int,
        extractKey: () -> String?,
        dispatchNow: Boolean,
        setPendingKey: (String?) -> Unit,
        getPendingKey: () -> String?,
        currentWebViewUrl: () -> String?,
        loadedLoopbackPort: () -> Int,
        postDispatch: (() -> Unit) -> Unit,
        evaluateJs: (String) -> Unit,
    ): String? {
        if (isLaunchedFromHistory(intentFlags)) return null
        val key = extractKey()?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        setPendingKey(key)
        if (dispatchNow) {
            postDispatch {
                if (getPendingKey() != key) return@postDispatch
                if (!WebViewSecurityPolicy.isTrustedBridgeOrigin(currentWebViewUrl(), loadedLoopbackPort())) {
                    return@postDispatch
                }
                evaluateJs(OsmatNotificationHelper.buildDeepLinkJs(key))
            }
        }
        return key
    }

    fun captureDeepLinkIntent(
        intent: Intent?,
        dispatchNow: Boolean,
        setPendingKey: (String?) -> Unit,
        getPendingKey: () -> String?,
        webViewProvider: () -> WebView?,
        loopbackPortProvider: () -> Int,
    ): String? {
        if (intent == null) return null
        return captureSessionKey(
            intentFlags = intent.flags,
            extractKey = { OsmatNotificationHelper.extractSessionKey(intent) },
            dispatchNow = dispatchNow,
            setPendingKey = setPendingKey,
            getPendingKey = getPendingKey,
            currentWebViewUrl = { webViewProvider()?.url },
            loadedLoopbackPort = loopbackPortProvider,
            postDispatch = { action -> webViewProvider()?.post(action) },
            evaluateJs = { js ->
                val wv = webViewProvider() ?: return@captureSessionKey
                runCatching { wv.evaluateJavascript(js, null) }
            },
        )
    }
}
