package dev.tanner.osmat.keepalive

import android.content.res.AssetManager
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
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

    enum class PostRestartAction {
        HOT_SYNC_TOKEN,
        RELOAD_LOOPBACK,
        LOAD_FALLBACK,
    }

    data class PostRestartDecision(
        val action: PostRestartAction,
        val target: LiveLoopbackTarget? = null,
    )

    fun resolvePostRestartDecision(
        restartedPort: Int,
        loopbackToken: String?,
        loadedLoopbackPort: Int,
        currentUrl: String?,
        loopbackHost: String = LoopbackControlServer.LOOPBACK_HOST,
    ): PostRestartDecision {
        val liveTarget = resolveLiveLoopbackTarget(restartedPort, loopbackToken)
            ?: return PostRestartDecision(PostRestartAction.LOAD_FALLBACK)
        return if (shouldHotSyncTokenInsteadOfReload(liveTarget.port, loadedLoopbackPort, currentUrl, loopbackHost)) {
            PostRestartDecision(PostRestartAction.HOT_SYNC_TOKEN, liveTarget)
        } else {
            PostRestartDecision(PostRestartAction.RELOAD_LOOPBACK, liveTarget)
        }
    }

    class LoopbackRestartCoordinator {
        private val inFlight = AtomicBoolean(false)

        val isRestartInFlight: Boolean
            get() = inFlight.get()

        fun restartIfIdle(
            startAsync: ((Int) -> Unit) -> Unit,
            isActive: () -> Boolean,
            resolveDecision: (Int) -> PostRestartDecision,
            dispatchOnUi: (() -> Unit) -> Unit,
            onHotSync: (LiveLoopbackTarget) -> Unit,
            onReload: (LiveLoopbackTarget) -> Unit,
            onFallback: () -> Unit,
        ): Boolean {
            if (!inFlight.compareAndSet(false, true)) return false
            var handedOff = false
            try {
                startAsync { restartedPort ->
                    inFlight.set(false)
                    dispatchOnUi {
                        if (!isActive()) return@dispatchOnUi
                        val decision = resolveDecision(restartedPort)
                        when (decision.action) {
                            PostRestartAction.HOT_SYNC_TOKEN -> decision.target?.let(onHotSync) ?: onFallback()
                            PostRestartAction.RELOAD_LOOPBACK -> decision.target?.let(onReload) ?: onFallback()
                            PostRestartAction.LOAD_FALLBACK -> onFallback()
                        }
                    }
                }
                handedOff = true
                return true
            } finally {
                if (!handedOff) inFlight.set(false)
            }
        }

        fun restartForWebView(
            service: OsmatKeepAliveService,
            webView: WebView,
            isActive: () -> Boolean,
            loadedPort: () -> Int,
            dispatchOnUi: (() -> Unit) -> Unit,
            onReload: (LiveLoopbackTarget) -> Unit,
            onFallback: () -> Unit,
            onAfterHotSync: (() -> Unit)? = null,
            threadName: String = "osmat-loopback-resume",
        ): Boolean = restartIfIdle(
            startAsync = { onStarted ->
                restartLoopbackServerAsync(service, threadName = threadName, onStarted = onStarted)
            },
            isActive = isActive,
            resolveDecision = { restartedPort ->
                resolvePostRestartDecision(
                    restartedPort = restartedPort,
                    loopbackToken = service.loopbackToken,
                    loadedLoopbackPort = loadedPort(),
                    currentUrl = webView.url,
                )
            },
            dispatchOnUi = dispatchOnUi,
            onHotSync = { target ->
                runCatching { webView.evaluateJavascript(buildSyncLoopbackTokenJs(target.token), null) }
                onAfterHotSync?.invoke()
            },
            onReload = onReload,
            onFallback = onFallback,
        )
    }

    fun handleServiceConnected(
        coordinator: LoopbackRestartCoordinator,
        service: OsmatKeepAliveService,
        webView: WebView?,
        initialLoadStarted: Boolean,
        loadedLoopbackPort: Int,
        isActive: (WebView) -> Boolean,
        currentLoadedPort: () -> Int,
        dispatchOnUi: (() -> Unit) -> Unit,
        onLoadSurface: (port: Int, token: String?) -> Unit,
        onFallback: (WebView) -> Unit,
    ) {
        val port = service.boundPort
        val token = service.loopbackToken
        if (initialLoadStarted && webView != null && port <= 0) {
            coordinator.restartForWebView(
                service = service,
                webView = webView,
                isActive = { isActive(webView) },
                loadedPort = currentLoadedPort,
                dispatchOnUi = dispatchOnUi,
                onReload = { onLoadSurface(it.port, it.token) },
                onFallback = { onFallback(webView) },
                threadName = "osmat-loopback-bind",
            )
        } else if (initialLoadStarted && webView != null &&
            shouldHotSyncTokenInsteadOfReload(port, loadedLoopbackPort, webView.url)
        ) {
            if (token.isNotBlank()) {
                webView.post { runCatching { webView.evaluateJavascript(buildSyncLoopbackTokenJs(token), null) } }
            }
        } else if (WebViewSecurityPolicy.shouldReloadOnServiceConnected(port, loadedLoopbackPort, webView?.url) || !initialLoadStarted) {
            onLoadSurface(port, token)
        }
    }

    fun handleResume(
        coordinator: LoopbackRestartCoordinator,
        webView: WebView,
        container: ViewGroup?,
        serviceBound: Boolean,
        service: OsmatKeepAliveService?,
        pausedAtMs: Long,
        initialLoadStarted: Boolean,
        currentPageFinished: Boolean,
        isActive: () -> Boolean,
        isProbeCurrent: () -> Boolean,
        currentLoadedPort: () -> Int,
        dispatchOnUi: (() -> Unit) -> Unit,
        onHealthy: () -> Unit,
        onNeedsRecovery: () -> Unit,
        onReload: (LiveLoopbackTarget) -> Unit,
        onFallback: () -> Unit,
    ) {
        resumeWebViewSurface(webView, container)
        val runProbe = {
            if (shouldProbeAfterResume(pausedAtMs, initialLoadStarted, currentPageFinished) && isProbeCurrent()) {
                probeAfterResume(
                    webView = webView,
                    backgroundDurationMs = (System.currentTimeMillis() - pausedAtMs).coerceAtLeast(0L),
                    onHealthy = { if (isProbeCurrent()) onHealthy() },
                    onNeedsRecovery = { if (isProbeCurrent()) onNeedsRecovery() },
                )
            }
        }
        if (serviceBound && service != null && service.boundPort == 0) {
            coordinator.restartForWebView(
                service = service,
                webView = webView,
                isActive = isActive,
                loadedPort = currentLoadedPort,
                dispatchOnUi = dispatchOnUi,
                onReload = onReload,
                onFallback = onFallback,
                onAfterHotSync = runProbe,
                threadName = "osmat-loopback-resume",
            )
        } else {
            runProbe()
        }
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
    ): LoopbackRecoveryAction {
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
        return decision.action
    }

    fun resolveRecoverySessionKey(
        pendingDeepLinkSessionKey: String?,
        floatingSessionKey: String?,
        activeSessionKey: String?,
    ): String? = listOf(pendingDeepLinkSessionKey, floatingSessionKey, activeSessionKey)
        .firstNotNullOfOrNull { it?.trim()?.takeIf(String::isNotEmpty) }

    data class OverlayRecoverySnapshot(
        val hadOverlay: Boolean,
        val wasShowingOverlay: Boolean,
    )

    data class DeferredOverlayRecovery(
        val snapshot: OverlayRecoverySnapshot,
        val sessionKey: String?,
    )

    data class OverlayRecoveryAction(
        val shouldReopen: Boolean,
        val expand: Boolean,
    )

    fun resolveOverlayRecoveryAction(
        lifecycleState: Lifecycle.State,
        snapshot: OverlayRecoverySnapshot,
    ): OverlayRecoveryAction {
        if (lifecycleState != Lifecycle.State.CREATED || !snapshot.hadOverlay) {
            return OverlayRecoveryAction(shouldReopen = false, expand = false)
        }
        return OverlayRecoveryAction(shouldReopen = true, expand = snapshot.wasShowingOverlay)
    }

    fun shouldDeferOverlayRecovery(
        lifecycleState: Lifecycle.State,
        snapshot: OverlayRecoverySnapshot,
        reopenedImmediately: Boolean,
        loopbackAction: LoopbackRecoveryAction,
    ): Boolean = !reopenedImmediately &&
        resolveOverlayRecoveryAction(lifecycleState, snapshot).shouldReopen &&
        (loopbackAction == LoopbackRecoveryAction.RENDER_FALLBACK_AND_BIND_SERVICE ||
            loopbackAction == LoopbackRecoveryAction.RENDER_FALLBACK_AND_RESTART_SERVER)

    fun resolveFloatingBrowserOriginUrl(
        webViewUrl: String?,
        currentMainFrameUrl: String?,
        loadedLoopbackPort: Int,
    ): String? {
        val raw = webViewUrl?.trim()?.takeIf(String::isNotEmpty)
        return if (raw == null || (loadedLoopbackPort > 0 && raw == FALLBACK_BASE_URL)) {
            currentMainFrameUrl
        } else {
            raw
        }
    }

    fun isTrustedFloatingBrowserOrigin(
        webViewUrl: String?,
        currentMainFrameUrl: String?,
        loadedLoopbackPort: Int,
        loopbackHost: String = LoopbackControlServer.LOOPBACK_HOST,
    ): Boolean = WebViewSecurityPolicy.isTrustedBridgeOrigin(
        resolveFloatingBrowserOriginUrl(webViewUrl, currentMainFrameUrl, loadedLoopbackPort),
        loadedLoopbackPort,
        loopbackHost,
    )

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

    fun shouldFallbackOnHttpError(
        isForMainFrame: Boolean,
        scheme: String?,
        host: String?,
        port: Int,
        rawPath: String?,
        statusCode: Int,
        activeLoopbackPort: Int,
        loopbackHost: String = LoopbackControlServer.LOOPBACK_HOST,
    ): Boolean {
        if (!isForMainFrame || statusCode < 400) return false
        val expectedPort = activeLoopbackPort.takeIf { it > 0 } ?: return false
        if (!scheme.equals("http", ignoreCase = true) ||
            !host.equals(loopbackHost, ignoreCase = true) ||
            port != expectedPort
        ) {
            return false
        }
        val path = rawPath.orEmpty()
        if (path == "/v1" || path.startsWith("/v1/") || path == "/v3" || path.startsWith("/v3/")) {
            return false
        }
        return true
    }

    fun shouldFallbackOnHttpError(
        request: WebResourceRequest,
        errorResponse: WebResourceResponse,
        activeLoopbackPort: Int,
        loopbackHost: String = LoopbackControlServer.LOOPBACK_HOST,
    ): Boolean {
        val uri = request.url ?: return false
        return shouldFallbackOnHttpError(
            isForMainFrame = request.isForMainFrame,
            scheme = uri.scheme,
            host = uri.host,
            port = uri.port,
            rawPath = uri.path,
            statusCode = errorResponse.statusCode,
            activeLoopbackPort = activeLoopbackPort,
            loopbackHost = loopbackHost,
        )
    }

    fun interceptPackagedWebAsset(
        assets: AssetManager,
        request: WebResourceRequest,
        liveBoundPort: Int,
    ): WebResourceResponse? {
        val uri = request.url ?: return null
        val scheme = uri.scheme?.lowercase().orEmpty()
        val host = uri.host?.lowercase().orEmpty()
        if (!shouldInterceptPackagedWebAsset(request.method, scheme, host, uri.port, uri.path, liveBoundPort)) {
            return null
        }
        val rel = uri.path.orEmpty().trimStart('/').ifEmpty { "index.html" }
        val stream = runCatching { assets.open("web/$rel") }.getOrNull() ?: return null
        val meta = WebViewSecurityPolicy.interceptedAssetMeta(rel)
        return WebResourceResponse(meta.mimeType, meta.encoding, 200, "OK", meta.headers, stream)
    }

    fun shouldProbeAfterResume(
        pausedAtMs: Long,
        initialLoadStarted: Boolean,
        currentPageFinished: Boolean,
    ): Boolean = pausedAtMs > 0L && initialLoadStarted && currentPageFinished

    fun loadFallbackHtml(
        webView: WebView,
        serverVersion: String = LoopbackControlServer.SERVER_VERSION,
    ) {
        webView.loadDataWithBaseURL(
            FALLBACK_BASE_URL,
            buildFallbackHtml(serverVersion),
            "text/html",
            "utf-8",
            FALLBACK_BASE_URL,
        )
    }

    fun resumeWebViewSurface(webView: WebView, container: ViewGroup?) {
        runCatching {
            webView.onResume()
            webView.resumeTimers()
            webView.invalidate()
            webView.postInvalidateOnAnimation()
            webView.scrollBy(0, 0)
            container?.requestLayout()
        }
    }

    fun destroyAndDetachWebView(container: ViewGroup, webView: WebView?, bridgeName: String) {
        webView?.apply {
            runCatching { removeJavascriptInterface(bridgeName); stopLoading() }
            runCatching { container.removeView(this) }
            runCatching { destroy() }
        }
    }

    enum class ResumeProbeOutcome {
        HEALTHY,
        LOADING,
        NEEDS_RECOVERY,
    }

    fun classifyResumeProbeResult(raw: String?): ResumeProbeOutcome =
        when (raw?.trim()?.trim('"').orEmpty()) {
            "ok" -> ResumeProbeOutcome.HEALTHY
            "loading" -> ResumeProbeOutcome.LOADING
            else -> ResumeProbeOutcome.NEEDS_RECOVERY
        }

    fun buildSyncLoopbackTokenJs(token: String): String {
        val escaped = JsonPrimitive(token).toString()
        return "(function(){try{if(window.__osmatSyncLoopbackToken){window.__osmatSyncLoopbackToken($escaped);}}catch(_e){}})();"
    }

    fun buildResumeProbeJs(backgroundDurationMs: Long): String {
        val clamped = backgroundDurationMs.coerceAtLeast(0L)
        return "(function(){try{" +
            "if(document.readyState==='loading'){return 'loading';}" +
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
     * An in-flight `'loading'` document is left intact so `onPageFinished` can complete.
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
                when (classifyResumeProbeResult(raw)) {
                    ResumeProbeOutcome.HEALTHY -> onHealthy()
                    ResumeProbeOutcome.LOADING -> Unit
                    ResumeProbeOutcome.NEEDS_RECOVERY -> onNeedsRecovery("resume_probe_$clean")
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
