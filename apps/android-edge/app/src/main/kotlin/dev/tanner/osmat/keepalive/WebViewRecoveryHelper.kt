package dev.tanner.osmat.keepalive

import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import kotlinx.serialization.json.JsonPrimitive
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Android WebView background-resume white-screen recovery & zero-reload loopback token sync.
 * Handles renderer process deaths, compositor surface eviction after long background sleep,
 * and same-port service rebinds without wiping healthy React state.
 *
 * Author: Tanner
 */
internal object WebViewRecoveryHelper {

    private const val RECOVERY_COOLDOWN_MS = 2_500L
    private const val MAX_CONSECUTIVE_RECOVERIES = 4
    internal const val RECOVERY_WINDOW_RESET_MS = 120_000L
    private const val RESUME_PROBE_TIMEOUT_MS = 1_800L

    fun isHealthyLoopbackUrl(
        url: String?,
        loadedLoopbackPort: Int,
        loopbackHost: String = LoopbackControlServer.LOOPBACK_HOST,
    ): Boolean {
        if (loadedLoopbackPort <= 0) return false
        val expectedPrefix = "http://$loopbackHost:$loadedLoopbackPort/"
        return url != null && url.startsWith(expectedPrefix)
    }

    fun shouldHotSyncTokenInsteadOfReload(
        boundPort: Int,
        loadedLoopbackPort: Int,
        currentUrl: String?,
        loopbackHost: String = LoopbackControlServer.LOOPBACK_HOST,
    ): Boolean = boundPort > 0 && loadedLoopbackPort == boundPort &&
        isHealthyLoopbackUrl(currentUrl, loadedLoopbackPort, loopbackHost)

    fun effectiveConsecutiveRecoveries(
        nowMs: Long,
        lastRecoveryAtMs: Long,
        consecutiveRecoveries: Int,
    ): Int {
        if (consecutiveRecoveries <= 0) return 0
        if (lastRecoveryAtMs > 0L && (nowMs - lastRecoveryAtMs) >= RECOVERY_WINDOW_RESET_MS) return 0
        return consecutiveRecoveries
    }

    fun nextConsecutiveRecoveries(
        nowMs: Long,
        lastRecoveryAtMs: Long,
        consecutiveRecoveries: Int,
    ): Int = effectiveConsecutiveRecoveries(nowMs, lastRecoveryAtMs, consecutiveRecoveries) + 1

    fun shouldAttemptAutoRecovery(
        nowMs: Long,
        lastRecoveryAtMs: Long,
        consecutiveRecoveries: Int,
    ): Boolean {
        if (effectiveConsecutiveRecoveries(nowMs, lastRecoveryAtMs, consecutiveRecoveries) >= MAX_CONSECUTIVE_RECOVERIES) {
            return false
        }
        return lastRecoveryAtMs <= 0L || (nowMs - lastRecoveryAtMs) >= RECOVERY_COOLDOWN_MS
    }

    fun buildSyncLoopbackTokenJs(token: String): String {
        val escaped = JsonPrimitive(token).toString()
        return "(function(){try{if(window.__osmatSyncLoopbackToken){window.__osmatSyncLoopbackToken($escaped);}}catch(_e){}})();"
    }

    fun buildResumeProbeJs(backgroundDurationMs: Long): String {
        val clamped = backgroundDurationMs.coerceAtLeast(0L)
        return "(function(){try{" +
            "var r=document.getElementById('root');" +
            "var ok=Boolean(r&&r.childElementCount>0&&document.readyState!=='uninitialized');" +
            "if(ok){" +
            "window.dispatchEvent(new CustomEvent('osmat:android-resumed',{detail:{backgroundDurationMs:$clamped}}));" +
            "if(window.requestAnimationFrame&&document.body){" +
            "var b=document.body;var prev=b.style.opacity;b.style.opacity='0.999';" +
            "window.requestAnimationFrame(function(){void b.offsetHeight;b.style.opacity=prev;});" +
            "}" +
            "return 'ok';" +
            "}" +
            "return 'empty';" +
            "}catch(_e){return 'err';}})();"
    }

    /**
     * Probes the WebView JS runtime & `#root` DOM after returning from background.
     * If JS does not respond within [RESUME_PROBE_TIMEOUT_MS] or reports an empty `#root`,
     * invokes [onNeedsRecovery] on the main thread so the host can seamlessly rebuild/reload.
     */
    fun probeAfterResume(
        webView: WebView,
        backgroundDurationMs: Long,
        onHealthy: () -> Unit,
        onNeedsRecovery: (reason: String) -> Unit,
    ) {
        val mainHandler = Handler(Looper.getMainLooper())
        val settled = AtomicBoolean(false)
        val timeoutTask = Runnable {
            if (settled.compareAndSet(false, true)) {
                onNeedsRecovery("resume_probe_timeout")
            }
        }
        mainHandler.postDelayed(timeoutTask, RESUME_PROBE_TIMEOUT_MS)
        runCatching {
            webView.evaluateJavascript(buildResumeProbeJs(backgroundDurationMs)) { raw ->
                if (!settled.compareAndSet(false, true)) return@evaluateJavascript
                mainHandler.removeCallbacks(timeoutTask)
                val clean = raw?.trim()?.trim('"').orEmpty()
                if (clean == "ok") {
                    onHealthy()
                } else {
                    onNeedsRecovery("resume_probe_$clean")
                }
            }
        }.onFailure {
            if (settled.compareAndSet(false, true)) {
                mainHandler.removeCallbacks(timeoutTask)
                onNeedsRecovery("resume_eval_failed")
            }
        }
    }
}
