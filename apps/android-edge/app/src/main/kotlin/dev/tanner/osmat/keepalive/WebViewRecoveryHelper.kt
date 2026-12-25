package dev.tanner.osmat.keepalive

import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import androidx.lifecycle.Lifecycle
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

    internal const val RECOVERY_COOLDOWN_MS = 2_500L
    internal const val MAX_CONSECUTIVE_RECOVERIES = 4
    internal const val RECOVERY_WINDOW_RESET_MS = 120_000L
    internal const val FALLBACK_BASE_URL = "http://127.0.0.1/"
    private const val RESUME_PROBE_TIMEOUT_MS = 1_800L

    fun isHealthyLoopbackUrl(
        url: String?,
        loadedLoopbackPort: Int,
        loopbackHost: String = LoopbackControlServer.LOOPBACK_HOST,
    ): Boolean {
        if (loadedLoopbackPort <= 0) return false
        val raw = url?.trim() ?: return false
        val expectedOrigin = "http://$loopbackHost:$loadedLoopbackPort"
        return raw == expectedOrigin || raw.startsWith("$expectedOrigin/")
    }

    fun shouldHotSyncTokenInsteadOfReload(
        boundPort: Int,
        loadedLoopbackPort: Int,
        currentUrl: String?,
        loopbackHost: String = LoopbackControlServer.LOOPBACK_HOST,
    ): Boolean = boundPort > 0 && loadedLoopbackPort == boundPort &&
        isHealthyLoopbackUrl(currentUrl, loadedLoopbackPort, loopbackHost)

    fun isRetryAllowedOrigin(
        currentUrl: String?,
        loadedLoopbackPort: Int,
        boundPort: Int = 0,
        loopbackHost: String = LoopbackControlServer.LOOPBACK_HOST,
    ): Boolean {
        val raw = currentUrl?.trim()?.takeIf { it.isNotEmpty() } ?: return false
        val activePort = boundPort.takeIf { it > 0 } ?: loadedLoopbackPort
        if (WebViewSecurityPolicy.isTrustedBridgeOrigin(raw, activePort, loopbackHost)) return true
        return loadedLoopbackPort == 0 && (raw == "http://$loopbackHost/" || raw == "http://$loopbackHost")
    }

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
        val effectiveCount = effectiveConsecutiveRecoveries(nowMs, lastRecoveryAtMs, consecutiveRecoveries)
        if (effectiveCount >= MAX_CONSECUTIVE_RECOVERIES) return false
        return lastRecoveryAtMs <= 0L || (nowMs - lastRecoveryAtMs) >= RECOVERY_COOLDOWN_MS
    }

    enum class SurfaceRecoveryMode {
        SKIP,
        AUTO_RECOVER,
        FALLBACK_ONLY,
    }

    data class SurfaceRecoveryPlan(
        val mode: SurfaceRecoveryMode,
        val recreateWebView: Boolean,
        val nextConsecutiveRecoveries: Int,
        val nextLastRecoveryAtMs: Long,
    )

    data class LiveLoopbackTarget(
        val port: Int,
        val token: String,
    ) {
        fun buildBootUrl(loopbackHost: String = LoopbackControlServer.LOOPBACK_HOST): String =
            WebViewSecurityPolicy.buildLoopbackBootUrl(
                loopbackHost = loopbackHost,
                boundPort = port,
                loopbackToken = token,
            )
    }

    enum class LoopbackRecoveryAction {
        LOAD_LIVE_TARGET,
        RENDER_FALLBACK_AND_BIND_SERVICE,
        RENDER_FALLBACK_AND_RESTART_SERVER,
        RENDER_FALLBACK_ONLY,
    }

    data class LoopbackRecoveryDecision(
        val action: LoopbackRecoveryAction,
        val target: LiveLoopbackTarget? = null,
    )

    fun planSurfaceRecovery(
        nowMs: Long,
        lastRecoveryAtMs: Long,
        consecutiveRecoveries: Int,
        recreateRequested: Boolean,
        rendererGone: Boolean,
    ): SurfaceRecoveryPlan {
        if (shouldAttemptAutoRecovery(nowMs, lastRecoveryAtMs, consecutiveRecoveries)) {
            return SurfaceRecoveryPlan(
                mode = SurfaceRecoveryMode.AUTO_RECOVER,
                recreateWebView = recreateRequested || rendererGone,
                nextConsecutiveRecoveries = nextConsecutiveRecoveries(nowMs, lastRecoveryAtMs, consecutiveRecoveries),
                nextLastRecoveryAtMs = nowMs,
            )
        }
        if (rendererGone) {
            return SurfaceRecoveryPlan(
                mode = SurfaceRecoveryMode.FALLBACK_ONLY,
                recreateWebView = true,
                nextConsecutiveRecoveries = consecutiveRecoveries,
                nextLastRecoveryAtMs = lastRecoveryAtMs,
            )
        }
        return SurfaceRecoveryPlan(
            mode = SurfaceRecoveryMode.SKIP,
            recreateWebView = false,
            nextConsecutiveRecoveries = consecutiveRecoveries,
            nextLastRecoveryAtMs = lastRecoveryAtMs,
        )
    }

    fun resolveLiveLoopbackTarget(
        boundPort: Int?,
        loopbackToken: String?,
    ): LiveLoopbackTarget? {
        val port = boundPort ?: return null
        if (port <= 0) return null
        val token = loopbackToken?.trim()?.takeIf(String::isNotEmpty) ?: return null
        return LiveLoopbackTarget(port = port, token = token)
    }

    fun resolveLoopbackRecoveryDecision(
        serviceBound: Boolean,
        hasService: Boolean,
        boundPort: Int?,
        loopbackToken: String?,
    ): LoopbackRecoveryDecision {
        val liveTarget = resolveLiveLoopbackTarget(boundPort, loopbackToken)
        if (liveTarget != null) {
            return LoopbackRecoveryDecision(LoopbackRecoveryAction.LOAD_LIVE_TARGET, liveTarget)
        }
        return when {
            !serviceBound -> LoopbackRecoveryDecision(LoopbackRecoveryAction.RENDER_FALLBACK_AND_BIND_SERVICE)
            hasService && (boundPort ?: 0) <= 0 -> LoopbackRecoveryDecision(LoopbackRecoveryAction.RENDER_FALLBACK_AND_RESTART_SERVER)
            else -> LoopbackRecoveryDecision(LoopbackRecoveryAction.RENDER_FALLBACK_ONLY)
        }
    }

    fun shouldInterceptPackagedWebAsset(
        method: String?,
        scheme: String?,
        host: String?,
        port: Int,
        rawPath: String?,
        liveBoundPort: Int?,
        loopbackHost: String = LoopbackControlServer.LOOPBACK_HOST,
    ): Boolean {
        val activePort = liveBoundPort?.takeIf { it > 0 } ?: return false
        if (!method.equals("GET", ignoreCase = true)) return false
        if (!scheme.equals("http", ignoreCase = true) || !host.equals(loopbackHost, ignoreCase = true) || port != activePort) {
            return false
        }
        val path = rawPath.orEmpty()
        if (path.startsWith("/v1/") || path.startsWith("/v3/")) return false
        val rel = path.trimStart('/').ifEmpty { "index.html" }
        return !rel.contains('\\') && rel.split('/').none { it == ".." || it == "." }
    }

    fun restartLoopbackServerAsync(
        service: OsmatKeepAliveService,
        threadName: String = "osmat-loopback-recover",
        onStarted: (Int) -> Unit,
    ) {
        Thread({ onStarted(service.ensureLoopbackServerStarted()) }, threadName).apply {
            isDaemon = true
            start()
        }
    }

    fun executeLoopbackRecovery(
        serviceBound: Boolean,
        service: OsmatKeepAliveService?,
        onLoadTarget: (LiveLoopbackTarget) -> Unit,
        onRenderFallback: () -> Unit,
        onBindService: () -> Unit,
        onServerRestarted: (Int) -> Unit,
    ) {
        val decision = resolveLoopbackRecoveryDecision(
            serviceBound = serviceBound,
            hasService = service != null,
            boundPort = service?.boundPort,
            loopbackToken = service?.loopbackToken,
        )
        when (decision.action) {
            LoopbackRecoveryAction.LOAD_LIVE_TARGET -> decision.target?.let(onLoadTarget) ?: onRenderFallback()
            LoopbackRecoveryAction.RENDER_FALLBACK_AND_BIND_SERVICE -> {
                onRenderFallback()
                onBindService()
            }
            LoopbackRecoveryAction.RENDER_FALLBACK_AND_RESTART_SERVER -> {
                onRenderFallback()
                if (service != null) {
                    restartLoopbackServerAsync(service, onStarted = onServerRestarted)
                }
            }
            LoopbackRecoveryAction.RENDER_FALLBACK_ONLY -> onRenderFallback()
        }
    }

    fun resolveRecoverySessionKey(
        pendingDeepLinkSessionKey: String?,
        floatingSessionKey: String?,
        activeSessionKey: String?,
    ): String? = listOf(pendingDeepLinkSessionKey, floatingSessionKey, activeSessionKey)
        .firstNotNullOfOrNull { it?.trim()?.takeIf(String::isNotEmpty) }

    fun shouldPauseRecoveredWebView(
        lifecycleState: Lifecycle.State,
        showingFloatingSession: Boolean,
    ): Boolean = !lifecycleState.isAtLeast(Lifecycle.State.STARTED) && !showingFloatingSession

    fun buildFallbackHtml(serverVersion: String = LoopbackControlServer.SERVER_VERSION): String {
        val safeVer = serverVersion
            .replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
            .replace("\"", "&quot;")
            .replace("'", "&#39;")
        return "<!doctype html><html style='color-scheme:light dark;font-family:system-ui'>" +
            "<style>" +
            "html{background:#F7F9FC;color:#121821}" +
            "button{margin-top:16px;padding:10px 18px;border:0;border-radius:10px;background:#1F6F54;color:#FFFFFF;font:500 14px/1.2 system-ui;cursor:pointer}" +
            "button:active{opacity:.85}" +
            "@media(prefers-color-scheme:dark){html{background:#0E121B;color:#EEF2F8}button{background:#217A5C;color:#FFFFFF}}" +
            "</style>" +
            "<body style='margin:24px'>" +
            "<h3 style='margin:0 0 8px;font-weight:600'>Osmat Edge v$safeVer</h3>" +
            "<p style='margin:0;opacity:.82'>本地服务暂时不可用或正在启动，请点击重试重新连接。</p>" +
            "<button type='button' id='osmat-retry-btn' onclick='window.OsmatAndroidBridge&&window.OsmatAndroidBridge.retryWorkbenchLoad&&window.OsmatAndroidBridge.retryWorkbenchLoad()'>重新连接</button>" +
            "</body></html>"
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
