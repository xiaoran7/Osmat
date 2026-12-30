package dev.tanner.osmat

import android.annotation.SuppressLint
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.os.Looper
import android.view.HapticFeedbackConstants
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.Lifecycle
import dev.tanner.osmat.keepalive.DeepLinkAccountFence
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OsmatKeepAliveService
import dev.tanner.osmat.keepalive.OsmatNotificationHelper
import dev.tanner.osmat.keepalive.OsmatProactivePermissionCoordinator
import dev.tanner.osmat.keepalive.OsmatWorkOverlayManager
import dev.tanner.osmat.keepalive.OverlayExternalLinkHandoff
import dev.tanner.osmat.keepalive.WebViewRecoveryHelper
import dev.tanner.osmat.keepalive.WebViewSecurityPolicy
import dev.tanner.osmat.push.OsmatPushManager
import dev.tanner.osmat.privilege.NowPlayingController
import dev.tanner.osmat.privilege.ShizukuBinderManager
import dev.tanner.osmat.privilege.ShizukuController
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.ByteArrayInputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * Primary Mint-Porcelain / Forest-Ink Android Edge v2.0.0 host activity.
 * Starts and binds [OsmatKeepAliveService], enforces cookie-free WebView isolation,
 * loads `http://127.0.0.1:<loopbackPort>/index.html?osmat_token=<token>` with packaged asset fallback,
 * and exposes `@JavascriptInterface` [OsmatAndroidBridge].
 *
 * Author: Tanner
 */
class MainActivity : FragmentActivity() {

    private var rootContainer: FrameLayout? = null
    private var webView: WebView? = null
    private var webViewDensity = 0
    @Volatile internal var keepAliveService: OsmatKeepAliveService? = null
    private var serviceBound: Boolean = false
    private var initialLoadStarted: Boolean = false
    private var currentPageFinished: Boolean = false
    @Volatile private var loadedLoopbackPort: Int = 0
    @Volatile internal var floatingSessionKey = ""
    @Volatile private var currentMainFrameUrl: String? = null
    private var backPressedCallback: OnBackPressedCallback? = null
    private val fileChooser = OsmatWorkOverlayManager.createFileChooserCoordinator(this)
    @Volatile private var safeTopDp: Int = 0
    @Volatile private var safeBottomDp: Int = 0
    @Volatile private var safeLeftDp: Int = 0
    @Volatile private var safeRightDp: Int = 0
    @Volatile private var imeVisible: Boolean = false
    private var lastPausedAtMs: Long = 0L
    private var lastRecoveryAtMs: Long = 0L
    private var consecutiveRecoveries: Int = 0
    private var shouldClearHistoryOnNextFinish: Boolean = false
    private var requestedNotifPermThisLaunch: Boolean = false
    private var lastKnownNotifPermState: String? = null
    @Volatile internal var pendingDeepLinkSessionKey: String? = null
    private val loopbackRestart = WebViewRecoveryHelper.LoopbackRestartCoordinator()
    internal val dictation = OsmatDictation(this) { payload ->
        val view = webView
        if (view != null && WebViewSecurityPolicy.isTrustedBridgeOrigin(view.url, loadedLoopbackPort)) {
            view.evaluateJavascript("window.dispatchEvent(new CustomEvent('osmat-dictation',{detail:$payload}))", null)
        }
    }

    internal fun startDictation(id: String, language: String) {
        if (WebViewSecurityPolicy.isTrustedBridgeOrigin(webView?.url, loadedLoopbackPort)) {
            dictation.start(id, language, OsmatWorkOverlayManager.showingSession)
        }
    }

    internal val notifPermLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (OsmatNotificationHelper.onPermissionResult(this, granted)) {
                lastKnownNotifPermState = OsmatNotificationHelper.getNotificationPermissionState(this)
                pushNotifPermissionToWebView()
            }
            if (granted) pushFcmTokenReadyToWebView()
        }

    private val fileChooserLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            fileChooser.onActivityResult(result.resultCode, result.data)
        }

    internal val secureStore by lazy { SecureConfigStore.getInstance(applicationContext) }
    internal val nowPlayingController by lazy { NowPlayingController(applicationContext) }
    internal val shizukuBinderManager by lazy { ShizukuBinderManager.getInstance(applicationContext) }
    internal val shizukuController: ShizukuController
        get() = shizukuBinderManager.controller

    private val serviceConnection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
            val local = binder as? OsmatKeepAliveService.LocalBinder ?: return
            keepAliveService = local.service
            serviceBound = true
            OsmatNotificationHelper.applyStartupKeepAlive(applicationContext, local.service)
            WebViewRecoveryHelper.handleServiceConnected(
                coordinator = loopbackRestart,
                service = local.service,
                webView = webView,
                initialLoadStarted = initialLoadStarted,
                loadedLoopbackPort = loadedLoopbackPort,
                isActive = { wv -> !isFinishing && !isDestroyed && webView === wv },
                currentLoadedPort = { loadedLoopbackPort },
                dispatchOnUi = { runOnUiThread(it) },
                onLoadSurface = ::loadWorkbenchSurface,
                onFallback = ::loadAssetFallback,
            )
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            keepAliveService = null
            serviceBound = false
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        configureEdgeToEdgeWindow()
        requestedNotifPermThisLaunch = savedInstanceState?.getBoolean(STATE_NOTIF_PERM_REQUESTED, false) == true
        lastKnownNotifPermState = OsmatNotificationHelper.getNotificationPermissionState(this)
        pendingDeepLinkSessionKey = savedInstanceState?.getString(STATE_PENDING_DEEP_LINK)
        DeepLinkAccountFence.attachActivity(this)
        if (savedInstanceState == null) captureDeepLinkIntent(intent, dispatchNow = false)

        OsmatNotificationHelper.applyStartupKeepAlive(applicationContext, keepAliveService)
        OsmatPushManager.setOnTokenReadyListener { pushFcmTokenReadyToWebView() }
        OsmatPushManager.initAndSyncAsync(applicationContext)
        bindKeepAliveService()

        val configuredWebView = createConfiguredWebView()
        webView = configuredWebView
        val container = FrameLayout(this).apply {
            setBackgroundColor(initialSurfaceBgColor())
            addView(
                configuredWebView,
                FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT,
                ),
            )
        }
        ViewCompat.setOnApplyWindowInsetsListener(container) { view, insets ->
            val sysBars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
            )
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            val density = resources.displayMetrics.density.takeIf { it > 0f } ?: 1f
            safeTopDp = kotlin.math.ceil(sysBars.top / density).toInt().coerceAtLeast(0)
            safeBottomDp = kotlin.math.ceil(sysBars.bottom / density).toInt().coerceAtLeast(0)
            safeLeftDp = kotlin.math.ceil(sysBars.left / density).toInt().coerceAtLeast(0)
            safeRightDp = kotlin.math.ceil(sysBars.right / density).toInt().coerceAtLeast(0)

            // Draw full edge-to-edge under transparent status & gesture bars; pad bottom only while IME is open.
            val imeLiftPx = if (ime.bottom > sysBars.bottom) ime.bottom else 0
            imeVisible = imeLiftPx > 0
            view.setPadding(0, 0, 0, imeLiftPx)
            pushSafeAreaInsetsToWebView()
            insets
        }
        rootContainer = container
        setContentView(container)
        OsmatWorkOverlayManager.attachActivity(this, fileChooser)
        ViewCompat.requestApplyInsets(container)

        val callback = object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val wv = webView
                if (wv == null) {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                    return
                }
                wv.evaluateJavascript(
                    "(function(){return window.__osmatHandleAndroidBack && window.__osmatHandleAndroidBack() ? '1' : '0';})()",
                ) { result ->
                    if (result == "\"1\"") {
                        // Tactile tick is emitted inside JS `window.__osmatHandleAndroidBack` so the haptics toggle is honored.
                    } else if (wv.canGoBack()) {
                        wv.goBack()
                    } else {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                    }
                }
            }
        }
        backPressedCallback = callback
        onBackPressedDispatcher.addCallback(this, callback)

        configuredWebView.postDelayed(
            {
                if (!initialLoadStarted) {
                    loadWorkbenchSurface(keepAliveService?.boundPort ?: 0, keepAliveService?.loopbackToken)
                }
            },
            350L,
        )
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        webView?.let { view ->
            view.settings.textZoom = (newConfig.fontScale * 100).toInt()
            if (webViewDensity != newConfig.densityDpi) {
                webViewDensity = newConfig.densityDpi
                view.post {
                    view.layout(0, 0, 0, 0)
                    view.requestLayout()
                }
            }
        }
        rootContainer?.requestApplyInsets()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        captureDeepLinkIntent(intent, dispatchNow = true)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putBoolean(STATE_NOTIF_PERM_REQUESTED, requestedNotifPermThisLaunch)
        pendingDeepLinkSessionKey?.let { outState.putString(STATE_PENDING_DEEP_LINK, it) }
    }

    override fun onStart() {
        super.onStart()
        webView?.let { wv ->
            runCatching {
                wv.onResume()
                wv.resumeTimers()
            }
        }
    }

    override fun onResume() {
        super.onResume()
        OsmatNotificationHelper.isForegroundVisible = true
        fileChooser.onActivityResumed()
        OsmatNotificationHelper.clearVisibleSessionNotifications(applicationContext)
        OsmatWorkOverlayManager.onAppForegroundChanged(applicationContext, true)
        dictation.onResume()
        backPressedCallback?.isEnabled = true
        if (!serviceBound) {
            bindKeepAliveService()
        }
        OsmatNotificationHelper.applyStartupKeepAlive(applicationContext, keepAliveService)
        val permStateNow = OsmatNotificationHelper.getNotificationPermissionState(this)
        val prevPermState = lastKnownNotifPermState
        if (OsmatNotificationHelper.shouldSyncPushOnPermissionTransition(prevPermState, permStateNow)) {
            OsmatPushManager.syncAfterPermissionGrantedAsync(applicationContext)
        }
        OsmatProactivePermissionCoordinator.onActivityResumed(this, notifPermLauncher, requestedNotifPermThisLaunch) {
            requestedNotifPermThisLaunch = true
        }
        lastKnownNotifPermState = permStateNow
        if (OsmatNotificationHelper.shouldDispatchPermissionChange(prevPermState, permStateNow)) pushNotifPermissionToWebView()
        val pausedAt = lastPausedAtMs.also { lastPausedAtMs = 0L }
        val wv = webView ?: return
        WebViewRecoveryHelper.handleResume(
            coordinator = loopbackRestart,
            webView = wv,
            container = rootContainer,
            serviceBound = serviceBound,
            service = keepAliveService,
            pausedAtMs = pausedAt,
            initialLoadStarted = initialLoadStarted,
            currentPageFinished = currentPageFinished,
            isActive = { !isFinishing && !isDestroyed && webView === wv },
            isProbeCurrent = { webView === wv && lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED) },
            currentLoadedPort = { loadedLoopbackPort },
            dispatchOnUi = { runOnUiThread(it) },
            onHealthy = { consecutiveRecoveries = 0; pushSafeAreaInsetsToWebView() },
            onNeedsRecovery = { recoverWebViewSurface(recreate = true) },
            onReload = { loadWorkbenchSurface(it.port, it.token) },
            onFallback = { loadAssetFallback(wv) },
        )
    }

    override fun onPause() {
        dictation.onPause()
        lastPausedAtMs = System.currentTimeMillis()
        OsmatNotificationHelper.isForegroundVisible = false
        super.onPause()
    }

    override fun onStop() {
        super.onStop()
        if (isChangingConfigurations) return
        dictation.onStop()
        OsmatWorkOverlayManager.onAppForegroundChanged(applicationContext, false)
        if (!OsmatWorkOverlayManager.showingSession) {
            webView?.let { wv ->
                runCatching {
                    wv.onPause()
                    wv.pauseTimers()
                }
            }
        }
    }

    internal fun pauseWebViewIfStopped() {
        if (lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) return
        webView?.let { wv -> runCatching { wv.onPause(); wv.pauseTimers() } }
    }

    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        dictation.onTrimMemory(level)
    }

    override fun onDestroy() {
        OsmatNotificationHelper.visibleSessionKey = ""
        DeepLinkAccountFence.detachActivity(this)
        OsmatWorkOverlayManager.detachActivity(this)
        dictation.onDestroy()
        OsmatProactivePermissionCoordinator.onActivityDestroyed()
        OsmatPushManager.setOnTokenReadyListener(null)
        fileChooser.onDestroy()
        if (serviceBound) {
            runCatching { unbindService(serviceConnection) }
            serviceBound = false
        }
        webView?.apply {
            removeJavascriptInterface(BRIDGE_NAME)
            stopLoading()
            destroy()
        }
        webView = null
        super.onDestroy()
    }

    private fun configureEdgeToEdgeWindow() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        @Suppress("DEPRECATION")
        run {
            window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS)
            window.clearFlags(
                WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS or
                    WindowManager.LayoutParams.FLAG_TRANSLUCENT_NAVIGATION,
            )
            window.statusBarColor = Color.TRANSPARENT
            window.navigationBarColor = Color.TRANSPARENT
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
                } else {
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                }
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isStatusBarContrastEnforced = false
            window.isNavigationBarContrastEnforced = false
        }
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = useDarkInitialSystemBarIcons(resources.configuration.uiMode)
            isAppearanceLightNavigationBars = useDarkInitialSystemBarIcons(resources.configuration.uiMode)
        }
    }

    private var lastPushedSafeInsets: String? = null

    internal fun pushSafeAreaInsetsToWebView() {
        val wv = webView ?: return
        val floating = OsmatWorkOverlayManager.hasSessionWindow
        val keyboard = !floating && imeVisible
        val top = if (floating) 0 else safeTopDp
        val bottom = if (floating || keyboard) 0 else safeBottomDp
        val left = if (floating) 0 else safeLeftDp
        val right = if (floating) 0 else safeRightDp
        val current = "$top,$bottom,$left,$right,$keyboard,$floating"
        if (current == lastPushedSafeInsets) return
        lastPushedSafeInsets = current
        val js = "(function(){var d=document.documentElement;if(!d)return;d.toggleAttribute('data-osmat-ime',$keyboard);d.toggleAttribute('data-osmat-floating',$floating);var s=d.style;s.setProperty('--osmat-safe-top','${top}px');s.setProperty('--osmat-safe-bottom','${bottom}px');s.setProperty('--osmat-safe-left','${left}px');s.setProperty('--osmat-safe-right','${right}px');})();"
        wv.post { runCatching { wv.evaluateJavascript(js, null) } }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createConfiguredWebView(): WebView {
        val view = WebView(this)
        webViewDensity = resources.configuration.densityDpi
        view.setBackgroundColor(initialSurfaceBgColor())
        view.isVerticalScrollBarEnabled = false
        view.isHorizontalScrollBarEnabled = false
        val webMeta = getSharedPreferences("osmat_web_meta", MODE_PRIVATE)
        val verStamp = "${BuildConfig.VERSION_CODE}_${BuildConfig.WEB_ASSET_STAMP}"
        if (webMeta.getString("assets_ver", null) != verStamp) {
            runCatching { view.clearCache(true) }
            webMeta.edit().putString("assets_ver", verStamp).apply()
        }

        CookieManager.getInstance().apply {
            setAcceptCookie(false)
            setAcceptThirdPartyCookies(view, false)
            removeAllCookies(null)
        }

        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = true
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            mediaPlaybackRequiresUserGesture = false
            cacheMode = WebSettings.LOAD_DEFAULT
        }

        view.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                wv: WebView,
                request: WebResourceRequest,
            ): WebResourceResponse? {
                val uri = request.url ?: return null
                val scheme = uri.scheme?.lowercase().orEmpty()
                val host = uri.host?.lowercase().orEmpty()
                val liveBoundPort = keepAliveService?.boundPort?.takeIf { it > 0 } ?: 0
                if (WebViewSecurityPolicy.shouldBlockSubframeRequest(
                        request.isForMainFrame, scheme, host, uri.port, uri.path, liveBoundPort, request.requestHeaders,
                    )
                ) {
                    return WebResourceResponse(
                        "text/plain", "utf-8", 403, "Forbidden",
                        mapOf("X-Frame-Options" to "DENY"), ByteArrayInputStream(ByteArray(0)),
                    )
                }
                return WebViewRecoveryHelper.interceptPackagedWebAsset(assets, request, liveBoundPort)
            }

            override fun shouldOverrideUrlLoading(
                wv: WebView,
                request: WebResourceRequest,
            ): Boolean {
                val uri = request.url ?: return true
                val scheme = uri.scheme?.lowercase().orEmpty()
                val host = uri.host?.lowercase().orEmpty()
                val path = uri.path.orEmpty()
                val loopbackPort = WebViewSecurityPolicy.resolveNavigationLoopbackPort(keepAliveService?.boundPort, loadedLoopbackPort)
                val isTrustedLoopback =
                    scheme == "http" && host == LoopbackControlServer.LOOPBACK_HOST && uri.port == loopbackPort
                val isTrustedAsset = WebViewSecurityPolicy.isTrustedAssetPath(scheme, path)
                if (isTrustedLoopback || isTrustedAsset) {
                    return false
                }
                if (scheme == "https" || scheme == "http" || scheme == "mailto") {
                    OverlayExternalLinkHandoff.openUri(this@MainActivity, uri)
                }
                return true
            }

            override fun onPageStarted(wv: WebView, url: String?, favicon: Bitmap?) {
                if (wv !== webView) return
                super.onPageStarted(wv, url, favicon)
                currentPageFinished = false
                dictation.cancel()
                floatingSessionKey = ""
                OsmatNotificationHelper.activeSessionKey = ""
                OsmatNotificationHelper.visibleSessionKey = null
                currentMainFrameUrl = url
            }

            override fun onPageFinished(wv: WebView, url: String?) {
                if (wv !== webView) return
                super.onPageFinished(wv, url)
                currentPageFinished = true
                currentMainFrameUrl = url
                if (WebViewRecoveryHelper.isHealthyLoopbackUrl(url, loadedLoopbackPort)) {
                    consecutiveRecoveries = 0
                }
                if (shouldClearHistoryOnNextFinish && url?.startsWith("http://") == true) {
                    shouldClearHistoryOnNextFinish = false
                    runCatching { wv.clearHistory() }
                }
                lastPushedSafeInsets = null
                pushSafeAreaInsetsToWebView()
            }

            override fun onRenderProcessGone(wv: WebView, detail: RenderProcessGoneDetail): Boolean {
                if (wv !== webView) return true
                recoverWebViewSurface(recreate = true, rendererGone = true)
                return true
            }

            override fun onReceivedError(wv: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (wv !== webView) return
                if (request.isForMainFrame && request.url?.scheme == "http") {
                    loadAssetFallback(wv)
                }
            }

            override fun onReceivedHttpError(
                wv: WebView,
                request: WebResourceRequest,
                errorResponse: WebResourceResponse,
            ) {
                if (wv !== webView) return
                val activePort = loadedLoopbackPort.takeIf { it > 0 } ?: (keepAliveService?.boundPort ?: 0)
                if (WebViewRecoveryHelper.shouldFallbackOnHttpError(request, errorResponse, activePort)) {
                    loadAssetFallback(wv)
                }
            }
        }

        view.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                wv: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?,
            ): Boolean {
                val accept = fileChooserParams?.acceptTypes?.filter { it.isNotBlank() }.orEmpty()
                val multiple = fileChooserParams?.mode == FileChooserParams.MODE_OPEN_MULTIPLE
                return fileChooser.start(filePathCallback) {
                    val intent = if (accept.singleOrNull() == "image/*") {
                        val request = PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)
                        if (multiple) ActivityResultContracts.PickMultipleVisualMedia().createIntent(this@MainActivity, request)
                        else ActivityResultContracts.PickVisualMedia().createIntent(this@MainActivity, request)
                    } else Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = accept.singleOrNull() ?: "*/*"
                        if (accept.size > 1) putExtra(Intent.EXTRA_MIME_TYPES, accept.toTypedArray())
                        if (multiple) putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    }
                    fileChooserLauncher.launch(intent)
                }
            }
        }

        view.addJavascriptInterface(OsmatAndroidBridge(this), BRIDGE_NAME)
        return view
    }

    private fun bindKeepAliveService() {
        runCatching { bindService(Intent(this, OsmatKeepAliveService::class.java), serviceConnection, Context.BIND_AUTO_CREATE) }
    }

    private fun recoverWebViewSurface(recreate: Boolean, rendererGone: Boolean = false) {
        if (isFinishing || isDestroyed) return
        val plan = WebViewRecoveryHelper.planSurfaceRecovery(
            System.currentTimeMillis(), lastRecoveryAtMs, consecutiveRecoveries, recreate, rendererGone,
        )
        if (plan.mode == WebViewRecoveryHelper.SurfaceRecoveryMode.SKIP) return
        consecutiveRecoveries = plan.nextConsecutiveRecoveries
        lastRecoveryAtMs = plan.nextLastRecoveryAtMs
        runOnUiThread {
            if (isFinishing || isDestroyed) return@runOnUiThread
            val container = if (plan.recreateWebView) rootContainer ?: return@runOnUiThread else null
            val overlaySnapshot = if (plan.recreateWebView) OsmatWorkOverlayManager.captureRecoverySnapshot() else null
            pendingDeepLinkSessionKey = WebViewRecoveryHelper.resolveRecoverySessionKey(
                pendingDeepLinkSessionKey, floatingSessionKey, OsmatNotificationHelper.activeSessionKey,
            )
            if (plan.recreateWebView && container != null) {
                OsmatWorkOverlayManager.closeSessionWindow()
                dictation.cancel()
                WebViewRecoveryHelper.destroyAndDetachWebView(container, webView, BRIDGE_NAME)
                lastPushedSafeInsets = null
                val fresh = createConfiguredWebView()
                webView = fresh
                container.addView(fresh, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
            }
            shouldClearHistoryOnNextFinish = true
            val recoveryAction = if (plan.mode == WebViewRecoveryHelper.SurfaceRecoveryMode.FALLBACK_ONLY) {
                webView?.let(::loadAssetFallback)
                WebViewRecoveryHelper.LoopbackRecoveryAction.RENDER_FALLBACK_ONLY
            } else {
                WebViewRecoveryHelper.executeLoopbackRecovery(
                    serviceBound = serviceBound,
                    service = keepAliveService,
                    onLoadTarget = { loadWorkbenchSurface(it.port, it.token) },
                    onRenderFallback = { webView?.let(::loadAssetFallback) },
                    onBindService = ::bindKeepAliveService,
                    onServerRestarted = { port ->
                        if (port > 0) runOnUiThread {
                            if (!isFinishing && !isDestroyed) loadWorkbenchSurface(port, keepAliveService?.loopbackToken)
                        }
                    },
                )
            }
            if (overlaySnapshot != null) OsmatWorkOverlayManager.restoreAfterRecovery(this, lifecycle.currentState, overlaySnapshot, pendingDeepLinkSessionKey, recoveryAction)
            if (WebViewRecoveryHelper.shouldPauseRecoveredWebView(lifecycle.currentState, OsmatWorkOverlayManager.showingSession)) {
                webView?.let { wv -> runCatching { wv.onPause(); wv.pauseTimers() } }
            }
        }
    }

    private fun loadWorkbenchSurface(loopbackPort: Int, loopbackToken: String? = null) {
        val wv = webView ?: return
        initialLoadStarted = true
        currentPageFinished = false
        val target = WebViewRecoveryHelper.resolveLiveLoopbackTarget(loopbackPort, loopbackToken)
        if (target != null) {
            if (loadedLoopbackPort == 0) shouldClearHistoryOnNextFinish = true
            loadedLoopbackPort = target.port
            val bootUrl = target.buildBootUrl()
            currentMainFrameUrl = bootUrl
            wv.loadUrl(bootUrl)
            OsmatWorkOverlayManager.consumeDeferredRecovery(this, lifecycle.currentState, wv)
        } else {
            loadAssetFallback(wv)
        }
    }

    private fun loadAssetFallback(wv: WebView) {
        loadedLoopbackPort = 0
        currentPageFinished = false
        currentMainFrameUrl = WebViewRecoveryHelper.FALLBACK_BASE_URL
        WebViewRecoveryHelper.loadFallbackHtml(wv)
    }

    private fun resolveActiveWebViewUrl(): String? = if (Looper.myLooper() == Looper.getMainLooper()) {
        webView?.url
    } else {
        val ref = AtomicReference<String?>(null)
        val latch = CountDownLatch(1)
        runOnUiThread {
            ref.set(webView?.url)
            latch.countDown()
        }
        if (latch.await(400L, TimeUnit.MILLISECONDS)) ref.get() else null
    }

    internal fun retryWorkbenchLoadFromBridge(): Boolean {
        if (isFinishing || isDestroyed) return false
        val activeUrl = resolveActiveWebViewUrl() ?: currentMainFrameUrl
        val service = keepAliveService
        val boundPort = service?.boundPort ?: 0
        if (!WebViewRecoveryHelper.isRetryAllowedOrigin(activeUrl, loadedLoopbackPort, boundPort)) return false
        val reloadOnUi: (Int) -> Unit = { resolvedPort ->
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                consecutiveRecoveries = 0
                lastRecoveryAtMs = 0L
                val portNow = resolvedPort.takeIf { it > 0 } ?: (keepAliveService?.boundPort ?: 0)
                if (!serviceBound) {
                    bindKeepAliveService()
                    if (portNow == 0) return@runOnUiThread
                }
                loadWorkbenchSurface(portNow, keepAliveService?.loopbackToken)
            }
        }
        if (boundPort == 0 && service != null) {
            if (Looper.myLooper() == Looper.getMainLooper()) {
                WebViewRecoveryHelper.restartLoopbackServerAsync(service, "osmat-loopback-retry", reloadOnUi)
            } else {
                reloadOnUi(service.ensureLoopbackServerStarted())
            }
        } else {
            reloadOnUi(boundPort)
        }
        return true
    }

    internal fun resolveTrustedLoopbackToken(): String {
        val token = keepAliveService?.loopbackToken.orEmpty()
        return if (token.isNotEmpty() && hasTrustedBridgeOrigin()) token else ""
    }

    internal fun hasTrustedBridgeOrigin(): Boolean {
        val port = keepAliveService?.boundPort?.takeIf { it > 0 } ?: loadedLoopbackPort
        return WebViewSecurityPolicy.isTrustedBridgeOrigin(resolveActiveWebViewUrl(), port)
    }

    internal fun floatingBrowser(): WebView? = webView?.takeIf {
        !isFinishing && !isDestroyed && it.parent === rootContainer &&
            WebViewRecoveryHelper.isTrustedFloatingBrowserOrigin(it.url, currentMainFrameUrl, loadedLoopbackPort)
    }

    internal fun getSafeAreaInsetsJson(): String = if (OsmatWorkOverlayManager.hasSessionWindow) {
        """{"top":0,"bottom":0,"left":0,"right":0}"""
    } else buildJsonObject {
        put("top", safeTopDp)
        put("bottom", if (imeVisible) 0 else safeBottomDp)
        put("left", safeLeftDp)
        put("right", safeRightDp)
    }.toString()

    internal fun applySystemBarAppearance(isDarkTheme: Boolean, darkTopBackdrop: Boolean) {
        runOnUiThread {
            val bgColor = if (isDarkTheme || darkTopBackdrop) OSMAT_DARK_BG_COLOR else OSMAT_MINT_BG_COLOR
            @Suppress("DEPRECATION")
            run {
                window.statusBarColor = Color.TRANSPARENT
                window.navigationBarColor = Color.TRANSPARENT
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                window.isStatusBarContrastEnforced = false
                window.isNavigationBarContrastEnforced = false
            }
            rootContainer?.setBackgroundColor(bgColor)
            webView?.setBackgroundColor(bgColor)
            WindowInsetsControllerCompat(window, window.decorView).apply {
                isAppearanceLightStatusBars = !(isDarkTheme || darkTopBackdrop)
                isAppearanceLightNavigationBars = !isDarkTheme
            }
        }
    }

    private fun initialSurfaceBgColor(): Int {
        val isNight = !useDarkInitialSystemBarIcons(resources.configuration.uiMode)
        return if (isNight) OSMAT_DARK_BG_COLOR else OSMAT_MINT_BG_COLOR
    }

    internal fun performWebViewHaptic(kind: String) {
        runOnUiThread {
            val feedback = when (kind) {
                "confirm" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    HapticFeedbackConstants.CONFIRM
                } else {
                    HapticFeedbackConstants.KEYBOARD_TAP
                }
                "reject" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    HapticFeedbackConstants.REJECT
                } else {
                    HapticFeedbackConstants.LONG_PRESS
                }
                "warning" -> HapticFeedbackConstants.LONG_PRESS
                "light" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                    HapticFeedbackConstants.TEXT_HANDLE_MOVE
                } else {
                    HapticFeedbackConstants.CLOCK_TICK
                }
                else -> HapticFeedbackConstants.CLOCK_TICK
            }
            webView?.performHapticFeedback(feedback)
        }
    }

    internal fun consumePendingDeepLinkSession(): String {
        if (pendingDeepLinkSessionKey == null || !hasTrustedBridgeOrigin()) return ""
        val key = pendingDeepLinkSessionKey.orEmpty()
        pendingDeepLinkSessionKey = null
        return key
    }

    private fun pushNotifPermissionToWebView() {
        val wv = webView ?: return
        wv.post { runCatching { wv.evaluateJavascript(OsmatNotificationHelper.buildPermissionChangeJs(this), null) } }
    }

    private fun pushFcmTokenReadyToWebView() {
        val wv = webView ?: return
        wv.post { runCatching { wv.evaluateJavascript(OsmatNotificationHelper.buildFcmTokenReadyJs(), null) } }
    }

    private fun captureDeepLinkIntent(intent: Intent?, dispatchNow: Boolean) {
        DeepLinkAccountFence.captureDeepLinkIntent(
            intent, dispatchNow, { pendingDeepLinkSessionKey = it }, { pendingDeepLinkSessionKey }, { webView }, { loadedLoopbackPort },
        )
    }

    companion object {
        const val BRIDGE_NAME = "OsmatAndroidBridge"
        private const val STATE_NOTIF_PERM_REQUESTED = "osmat_notif_perm_requested"
        private const val STATE_PENDING_DEEP_LINK = "osmat_pending_deep_link"
        private val OSMAT_MINT_BG_COLOR = 0xFFF7F9FC.toInt()
        private val OSMAT_DARK_BG_COLOR = 0xFF0E121B.toInt()
    }
}
