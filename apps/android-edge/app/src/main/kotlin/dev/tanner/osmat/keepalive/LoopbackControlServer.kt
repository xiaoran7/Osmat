package dev.tanner.osmat.keepalive

import android.content.Context
import android.util.Log
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.agenthub.NativeAgentHubKeepAliveStream
import dev.tanner.osmat.dovet.DovetGatewayClient
import dev.tanner.osmat.magpie.MagpieCloudGatewayClient
import dev.tanner.osmat.push.OsmatPushManager
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.privilege.EmbeddedTermuxBootstrap
import dev.tanner.osmat.privilege.NowPlayingController
import dev.tanner.osmat.privilege.ShizukuBinderManager
import dev.tanner.osmat.privilege.ShizukuController
import dev.tanner.osmat.privilege.ShizukuStepExecutor
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.FilterOutputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.Collections
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Local-only HTTP/1.1 + SSE v2.0.0 control server bound strictly to `127.0.0.1` (`port = 4391` or `0`).
 *
 * Author: Tanner
 *
 * Enforces [HttpOriginGuard], streams `/v1/events?after=<seq>` via [GatewayStreamHub],
 * exposes full v2 Android Shizuku / POSIX Terminal / Termux / Media / Config / Memory / Session
 * endpoints via [LoopbackV2Routes], streams multi-turn agent loops via [OnDeviceAgentRunner],
 * and serves packaged `assets/web/` files.
 */
class LoopbackControlServer(
    private val context: Context? = null,
    private val requestedPort: Int = DEFAULT_PORT,
    val streamHub: GatewayStreamHub = GatewayStreamHub(),
    private val assetLoader: ((String) -> ByteArray?)? = null,
    private val wireClient: PhoneDirectWireClient = PhoneDirectWireClient(),
    val configStore: SecureConfigStore = context?.let(SecureConfigStore::getInstance)
        ?: SecureConfigStore(SecureConfigStore.generateJvmTestKey()),
    val shizukuManager: ShizukuBinderManager = context?.let(ShizukuBinderManager::getInstance)
        ?: ShizukuBinderManager(context = null, controller = ShizukuController()),
    val posixShell: EmbeddedPosixShell = context?.let { EmbeddedPosixShell(it, shizukuManager) }
        ?: EmbeddedPosixShell(
            workspaceRoot = Files.createTempDirectory("osmat-loopback-ws").toFile(),
            shizukuRunner = { argv, timeoutMs, idempotent ->
                shizukuManager.execAllowlisted(argv, timeoutMs, idempotent)
            },
            shizukuManager = shizukuManager,
            shizukuController = shizukuManager.controller,
        ),
    val shizukuExecutor: ShizukuStepExecutor = context?.let { ShizukuStepExecutor(it, shizukuManager) }
        ?: ShizukuStepExecutor(
            context = null,
            backend = object : ShizukuStepExecutor.StepBackend {
                override fun refreshStatus() = shizukuManager.refreshState()
                override suspend fun dumpUiXml(displayId: Int) = shizukuManager.dumpCompactUiXml(displayId)
                override suspend fun captureScreenshotBytes(displayId: Int) = ByteArray(0)
                override suspend fun exec(argv: List<String>, timeoutMs: Long, idempotent: Boolean) =
                    shizukuManager.execAllowlisted(argv, timeoutMs, idempotent)
                override suspend fun setClipboardText(text: String) = false
                override fun resolveLaunchComponent(query: String): Pair<String, String>? = null
                override fun displaySize(displayId: Int) = 1080 to 2400
            },
            controller = shizukuManager.controller,
        ),
    val authToken: String? = null,
    private val onRunWakeAcquire: (() -> Unit)? = null,
    private val onRunWakeRelease: (() -> Unit)? = null,
    private val onInlineApprovalNeeded: ((approvalId: String, summary: String, sessionId: String?) -> Unit)? = null,
    private val onApprovalDismissed: ((approvalId: String) -> Unit)? = null,
) : AutoCloseable {

    constructor(
        context: Context,
        requestedPort: Int = DEFAULT_PORT,
        streamHub: GatewayStreamHub = GatewayStreamHub(),
        authToken: String? = null,
        onRunWakeAcquire: (() -> Unit)? = null,
        onRunWakeRelease: (() -> Unit)? = null,
        onInlineApprovalNeeded: ((approvalId: String, summary: String, sessionId: String?) -> Unit)? = null,
    ) : this(
        context = context.applicationContext, requestedPort = requestedPort, streamHub = streamHub,
        assetLoader = createCachedAssetLoader(context.applicationContext), authToken = authToken,
        onRunWakeAcquire = onRunWakeAcquire, onRunWakeRelease = onRunWakeRelease,
        onInlineApprovalNeeded = onInlineApprovalNeeded,
    )

    private val json = Json { ignoreUnknownKeys = true }
    private val running = AtomicBoolean(false)
    private val runs: MutableMap<String, String> = Collections.synchronizedMap(
        object : LinkedHashMap<String, String>(64, 0.75f, false) {
            override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, String>?): Boolean =
                size > MAX_STORED_RUNS
        },
    )
    private val nowPlayingController: NowPlayingController? = context?.let(::NowPlayingController)
    val agentHubClient: AgentHubGatewayClient = AgentHubGatewayClient(
        configStore = configStore,
        json = json,
        onFcmSyncStateChanged = { enabled ->
            context?.let { OsmatPushManager.setAgentHubFcmSyncEnabled(it, enabled) }
        },
    )
    val nativeAgentHubStream: NativeAgentHubKeepAliveStream = NativeAgentHubKeepAliveStream(
        configStore = configStore,
        agentHubClient = agentHubClient,
    )
    val crossDeviceBridge: AndroidCrossDeviceBridge = AndroidCrossDeviceBridge(
        context = context,
        configStore = configStore,
        agentHubClient = agentHubClient,
        posixShell = posixShell,
        shizukuExecutor = shizukuExecutor,
        nowPlayingController = nowPlayingController,
        json = json,
    )
    val magpieClient: MagpieCloudGatewayClient = MagpieCloudGatewayClient(configStore = configStore, json = json)
    val dovetClient: DovetGatewayClient = DovetGatewayClient(configStore = configStore, json = json)
    val runRegistry: AndroidRunRegistry = AndroidRunRegistry(
        streamHub = streamHub,
        onApprovalDismissed = { approvalId ->
            onApprovalDismissed?.invoke(approvalId)
            OsmatKeepAliveService.cancelInlineApproval(context, approvalId)
        },
        onRunStarted = if (context == null) null else { runId, sessionId ->
            OsmatWorkOverlayManager.onLocalRunStarted(runId, sessionId, configStore.getSession(sessionId)?.title)
        },
        onRunEvent = context?.let { OsmatWorkOverlayManager::onLocalRunEvent },
        onRunFinished = context?.let { OsmatWorkOverlayManager::onLocalRunFinished },
    )
    private val magpieRoutes = LoopbackMagpieRoutes(json = json, configStore = configStore, magpieClient = magpieClient)
    private val dovetRoutes = LoopbackDovetRoutes(json = json, dovetClient = dovetClient, workspaceRootProvider = { posixShell.workspaceRoot })
    private val agentRunner = OnDeviceAgentRunner(
        context = context, wireClient = wireClient, configStore = configStore, posixShell = posixShell,
        shizukuExecutor = shizukuExecutor, nowPlayingController = nowPlayingController,
        streamHub = streamHub, magpieClient = magpieClient, dovetClient = dovetClient, crossDeviceBridge = crossDeviceBridge,
        runsActive = { runRegistry.listActiveRuns().isNotEmpty() },
    )
    private val sessionAndRunRoutes = LoopbackSessionAndRunRoutes(
        json = json, configStore = configStore, agentRunner = agentRunner,
        runRegistry = runRegistry,
        onRunWakeAcquire = onRunWakeAcquire, onRunWakeRelease = onRunWakeRelease,
        onInlineApprovalNeeded = onInlineApprovalNeeded,
    )
    private val v2Routes = LoopbackV2Routes(
        context = context, json = json, configStore = configStore, posixShell = posixShell,
        shizukuManager = shizukuManager, shizukuExecutor = shizukuExecutor,
        nowPlayingController = nowPlayingController, agentHubClient = agentHubClient,
        nativeAgentHubStream = nativeAgentHubStream, crossDeviceBridge = crossDeviceBridge,
        magpieClient = magpieClient,
    )

    private val connectionPool = ThreadPoolExecutor(
        4,
        64,
        30L,
        TimeUnit.SECONDS,
        SynchronousQueue(),
        { r -> Thread(r, "osmat-loopback-http").apply { isDaemon = true } },
    ).apply { allowCoreThreadTimeOut(true) }
    private val runWorkerPool = Executors.newFixedThreadPool(2) { r ->
        Thread(r, "osmat-native-run").apply { isDaemon = true }
    }

    @Volatile
    private var serverSocket: ServerSocket? = null

    @Volatile
    private var acceptThread: Thread? = null

    val boundAddress: InetAddress = InetAddress.getByName(LOOPBACK_HOST)

    val boundPort: Int
        get() = serverSocket?.localPort ?: 0

    val baseUrl: String
        get() = "http://$LOOPBACK_HOST:$boundPort"

    @Synchronized
    fun start(): Int {
        if (running.get() && serverSocket?.isClosed == false) {
            return boundPort
        }
        val socket = try {
            ServerSocket(requestedPort, 64, boundAddress)
        } catch (_: Exception) {
            if (requestedPort != 0) ServerSocket(0, 64, boundAddress) else throw IllegalStateException("Loopback bind failed")
        }
        serverSocket = socket
        running.set(true)
        acceptThread = Thread({ acceptLoop(socket) }, "osmat-loopback-accept").apply {
            isDaemon = true
            start()
        }
        return socket.localPort
    }

    @Synchronized
    fun stop() {
        running.set(false)
        runCatching { serverSocket?.close() }
        serverSocket = null
        acceptThread?.interrupt()
        acceptThread = null
    }

    fun startNativeKeepAliveStream() {
        nativeAgentHubStream.start()
        crossDeviceBridge.startMobileNodeRelay()
    }

    fun stopNativeKeepAliveStream() {
        nativeAgentHubStream.stop()
        crossDeviceBridge.stopMobileNodeRelay()
    }

    fun notifyNetworkAvailability(available: Boolean, networkChanged: Boolean = false) {
        if (context != null) OsmatWorkOverlayManager.onNetworkChanged(available)
        if (!available || networkChanged) {
            agentHubClient.invalidateActiveTransport(accountSwitch = false)
        }
        nativeAgentHubStream.setNetworkAvailable(available, forceRefresh = networkChanged)
        crossDeviceBridge.setNetworkAvailable(available, networkChanged = networkChanged)
    }

    fun notifyNetworkChanged() = notifyNetworkAvailability(available = true, networkChanged = true)

    fun notifyScreenInteractive(interactive: Boolean) {
        nativeAgentHubStream.setScreenInteractive(interactive)
        crossDeviceBridge.setScreenInteractive(interactive)
    }

    override fun close() {
        agentRunner.dreams.close()
        runRegistry.close()
        crossDeviceBridge.close()
        nativeAgentHubStream.close()
        agentHubClient.invalidateActiveTransport(accountSwitch = false)
        stop()
        connectionPool.shutdownNow()
        runWorkerPool.shutdownNow()
    }

    private fun acceptLoop(socket: ServerSocket) {
        while (running.get() && !socket.isClosed) {
            try {
                val client = socket.accept()
                try {
                    connectionPool.execute {
                        try {
                            handleClient(client)
                        } catch (t: Throwable) {
                            runCatching { Log.e(LOG_TAG, "Unhandled loopback worker throwable", t) }
                            runCatching { client.close() }
                        }
                    }
                } catch (_: RejectedExecutionException) {
                    runCatching { client.close() }
                } catch (t: Throwable) {
                    runCatching { client.close() }
                    if (!running.get()) break
                }
            } catch (_: SocketException) {
                break
            } catch (_: Exception) {
                if (!running.get()) break
            }
        }
    }

    private class TrackingOutputStream(out: OutputStream) : FilterOutputStream(out) {
        @Volatile
        var wroteBytes: Boolean = false
            private set

        @Volatile
        var writeFailed: Boolean = false
            private set

        override fun write(b: Int) {
            wroteBytes = true
            try {
                out.write(b)
            } catch (e: java.io.IOException) {
                writeFailed = true
                throw e
            }
        }

        override fun write(b: ByteArray, off: Int, len: Int) {
            if (len > 0) wroteBytes = true
            try {
                out.write(b, off, len)
            } catch (e: java.io.IOException) {
                writeFailed = true
                throw e
            }
        }

        override fun flush() {
            try {
                out.flush()
            } catch (e: java.io.IOException) {
                writeFailed = true
                throw e
            }
        }

        fun resetTurn() {
            wroteBytes = false
            writeFailed = false
        }
    }

    private fun handleClient(client: Socket) {
        client.use { sock ->
            sock.tcpNoDelay = true
            sock.soTimeout = 30_000
            val input = BufferedInputStream(sock.getInputStream(), 16 * 1024)
            val trackedOut = TrackingOutputStream(BufferedOutputStream(sock.getOutputStream(), 16 * 1024))
            var handled = 0
            while (running.get() && handled < MAX_KEEPALIVE_REQUESTS) {
                trackedOut.resetTurn()
                sock.soTimeout = if (handled == 0) 30_000 else KEEPALIVE_IDLE_TIMEOUT_MS
                val keepAlive = try {
                    dispatchClientRequest(sock, input, trackedOut, allowKeepAlive = handled + 1 < MAX_KEEPALIVE_REQUESTS)
                } catch (err: Exception) {
                    if (err is java.io.IOException && (trackedOut.wroteBytes || trackedOut.writeFailed)) {
                        false
                    } else {
                        runCatching { Log.e(LOG_TAG, "Loopback request error", err) }
                        if (!trackedOut.wroteBytes && !trackedOut.writeFailed) {
                            runCatching {
                                val errJson = buildJsonObject {
                                    put("ok", false)
                                    put("error", "internal_error")
                                    put("message", err.message ?: "Unhandled loopback exception")
                                }.toString()
                                respondJson(trackedOut, 500, errJson, keepAlive = false)
                            }
                        }
                        false
                    }
                }
                if (!keepAlive) break
                handled += 1
            }
        }
    }

    private fun dispatchClientRequest(
        sock: Socket,
        input: BufferedInputStream,
        output: OutputStream,
        allowKeepAlive: Boolean,
    ): Boolean {
        val req = try {
            LoopbackHttpCodec.readRequest(input) ?: return false
        } catch (_: java.io.IOException) {
            return false
        } catch (e: LoopbackHttpCodec.HttpProtocolException) {
            val errJson = buildJsonObject {
                put("ok", false)
                put("error", e.errorCode)
                put("code", e.errorCode)
            }.toString()
            respondJson(output, e.status, errJson, keepAlive = false)
            return false
        }
        val isHead = req.method == "HEAD"
        val connTokens = req.rawHeaders.entries
            .filter { it.key.equals("connection", ignoreCase = true) }
            .flatMap { it.value.split(',') }
            .map { it.trim().lowercase(java.util.Locale.US) }
            .filter { it.isNotEmpty() }
        val wantsKeepAlive = "close" !in connTokens &&
            (req.httpVersion == "HTTP/1.1" || "keep-alive" in connTokens)
        val canKeepAlive = allowKeepAlive && connectionPool.activeCount < 32 && wantsKeepAlive
        val isRemoteStream = req.path == "/v3/remote/stream" || AgentHubGatewayClient.isDesktopStream(req.method, req.path)

        val port = boundPort
        val hostHeader = headerValue(req.rawHeaders, "host")
        if (!HttpOriginGuard.isHostAllowed(hostHeader, port)) {
            respondJson(output, 403, """{"ok":false,"error":"invalid_host","code":"invalid_host"}""", false, isHead)
            return false
        }

        val originHeader = headerValue(req.rawHeaders, "origin")
        if (!HttpOriginGuard.isOriginAllowed(originHeader, port)) {
            respondJson(output, 403, """{"ok":false,"error":"invalid_origin","code":"invalid_origin"}""", false, isHead)
            return false
        }

        if (req.method == "OPTIONS") {
            respondJson(output, 204, "", canKeepAlive)
            return canKeepAlive
        }

        val secFetchSite = headerValue(req.rawHeaders, "sec-fetch-site")
        if (HttpOriginGuard.isCrossSiteMutationBlocked(req.method, secFetchSite) ||
            !HttpOriginGuard.isSecFetchSiteAllowed(req.path, secFetchSite)
        ) {
            val err = buildJsonObject {
                put("ok", false)
                put("error", "cross_site_blocked")
                put("code", "cross_site_blocked")
            }.toString()
            respondJson(output, 403, err, false, isHead)
            return false
        }

        if (HttpOriginGuard.isApiProtectedRoute(req.path)) {
            val headerToken = headerValue(req.rawHeaders, "x-osmat-token")
            val queryToken = req.query["osmat_token"]
            if (!HttpOriginGuard.isLoopbackTokenValid(authToken, headerToken, queryToken)) {
                respondJson(output, 401, """{"ok":false,"error":"unauthorized","code":"LOOPBACK_TOKEN_REQUIRED"}""", false, isHead)
                return false
            }
        }

        val safeHeaders = HttpOriginGuard.sanitizeHeaders(req.rawHeaders)
        when {
            (req.method == "GET" || isHead) && req.path == "/v1/health" -> {
                val body = buildJsonObject {
                    put("ok", true)
                    put("service", "osmat-android-loopback")
                    put("applicationId", "dev.tanner.osmat")
                    put("version", SERVER_VERSION)
                    put("host", LOOPBACK_HOST)
                    put("port", port)
                    put("latestSeq", streamHub.latestSeq())
                    put("activeUpstreams", streamHub.activeUpstreamCount())
                    val ahStream = nativeAgentHubStream.telemetry()
                    put("nativeAgentHubStreamRunning", ahStream.running)
                    put("nativeAgentHubStreamConnected", ahStream.upstreamConnected)
                    put("nativeAgentHubBufferedEvents", ahStream.bufferedCount)
                    put("cookieStripped", safeHeaders.keys.none { it.equals("cookie", ignoreCase = true) })
                }.toString()
                respondJson(output, 200, body, canKeepAlive, isHead)
                return canKeepAlive
            }

            req.method == "GET" && req.path == "/v1/events" -> {
                sock.soTimeout = 0
                handleSseStream(req, safeHeaders, output)
                return false
            }

            req.path == "/v1/memory/dream" && (req.method == "GET" || req.method == "POST") -> {
                val (status, body) = agentRunner.dreams.handle(req)
                respondJson(output, status, body, canKeepAlive, false)
                return canKeepAlive
            }

            magpieRoutes.tryHandle(req, output, LOOPBACK_HOST, port, canKeepAlive) -> return canKeepAlive

            dovetRoutes.tryHandle(req, output, LOOPBACK_HOST, port, canKeepAlive && req.path != "/v1/plugins/dovet/stream" && !req.path.startsWith("/v1/plugins/dovet/file/")) ->
                return canKeepAlive && req.path != "/v1/plugins/dovet/stream" && !req.path.startsWith("/v1/plugins/dovet/file/")

            sessionAndRunRoutes.tryHandle(sock, req, safeHeaders, output, LOOPBACK_HOST, port, canKeepAlive && req.path != "/v1/runs/stream" && !req.path.endsWith("/events")) ->
                return canKeepAlive && req.path != "/v1/runs/stream" && !req.path.endsWith("/events")

            v2Routes.tryHandle(sock, req, safeHeaders, output, LOOPBACK_HOST, port, canKeepAlive && !isRemoteStream) ->
                return canKeepAlive && !isRemoteStream

            req.method == "GET" && req.path == "/v1/runs" -> {
                val snapshot = synchronized(runs) { runs.values.toList() }
                val body = buildJsonObject {
                    put("ok", true)
                    put(
                        "runs",
                        buildJsonArray {
                            snapshot.forEach { raw ->
                                runCatching { add(json.parseToJsonElement(raw)) }
                            }
                        },
                    )
                }.toString()
                respondJson(output, 200, body, canKeepAlive)
                return canKeepAlive
            }

            req.method == "POST" && (req.path == "/v1/runs" || req.path == "/v1/runs/live") -> {
                handleRunSubmission(req, safeHeaders, output)
                return false
            }

            req.path == "/v1" || req.path.startsWith("/v1/") || req.path == "/v3" || req.path.startsWith("/v3/") -> {
                respondJson(output, 404, """{"ok":false,"error":"not_found"}""", canKeepAlive, isHead)
                return canKeepAlive
            }

            req.method == "GET" || isHead -> {
                try {
                    LoopbackHttpCodec.writeStaticAsset(output, req.method, req.path, assetLoader, LOOPBACK_HOST, port, canKeepAlive)
                } catch (e: LoopbackHttpCodec.HttpProtocolException) {
                    val errJson = buildJsonObject { put("ok", false); put("error", e.errorCode) }.toString()
                    respondJson(output, e.status, errJson, false, isHead)
                    return false
                }
                return canKeepAlive
            }

            else -> {
                respondJson(output, 405, """{"ok":false,"error":"method_not_allowed"}""", canKeepAlive, isHead)
                return canKeepAlive
            }
        }
    }

    private fun headerValue(headers: Map<String, String>, targetName: String): String? =
        headers.entries.firstOrNull { it.key.equals(targetName, ignoreCase = true) }?.value

    private fun handleSseStream(
        req: LoopbackHttpCodec.ParsedHttpRequest,
        headers: Map<String, String>,
        output: OutputStream,
    ) {
        val afterRaw = req.query["after"]
            ?: headers.entries.firstOrNull { it.key.equals("last-event-id", ignoreCase = true) }?.value
        val afterSeq = afterRaw?.toLongOrNull() ?: 0L
        val replayOnly = req.query["replayOnly"] == "1" || req.query["once"] == "1"

        val headerText = buildString {
            append("HTTP/1.1 200 OK\r\n")
            append("Content-Type: text/event-stream; charset=utf-8\r\n")
            append("Cache-Control: no-cache, no-transform\r\n")
            append("Connection: keep-alive\r\n")
            append("X-Osmat-Auth-Mode: cookie-free-bearer\r\n")
            append("Access-Control-Allow-Origin: http://$LOOPBACK_HOST:$boundPort\r\n\r\n")
            append(": connected after=").append(afterSeq).append("\n\n")
        }
        streamHub.acquireUpstream()
        try {
            // Decouple producer threads from slow/frozen WebView sockets via a bounded per-client queue.
            val pendingFrames = ArrayBlockingQueue<StreamFrame>(128)
            val unsubscribe = if (replayOnly) {
                null
            } else {
                streamHub.subscribe { frame ->
                    if (!pendingFrames.offer(frame)) {
                        pendingFrames.poll()
                        pendingFrames.offer(frame)
                    }
                }
            }
            try {
                output.write(headerText.toByteArray(StandardCharsets.UTF_8))
                val replay = streamHub.replayAfter(afterSeq)
                var lastSentSeq = replay.effectiveAfterSeq
                for (missed in replay.frames) {
                    output.write(missed.sseWireBytes)
                    if (missed.seq > lastSentSeq) lastSentSeq = missed.seq
                }
                output.flush()
                if (replayOnly) return

                while (running.get()) {
                    val first = pendingFrames.poll(15, TimeUnit.SECONDS)
                    if (first == null) {
                        output.write(SSE_HEARTBEAT_BYTES)
                        output.flush()
                        continue
                    }
                    if (first.seq > lastSentSeq) {
                        output.write(first.sseWireBytes)
                        lastSentSeq = first.seq
                    }
                    // Drain any coalesced burst frames in a single flush.
                    while (true) {
                        val next = pendingFrames.poll() ?: break
                        if (next.seq > lastSentSeq) {
                            output.write(next.sseWireBytes)
                            lastSentSeq = next.seq
                        }
                    }
                    output.flush()
                }
            } catch (_: Exception) {
                // Client closed stream
            } finally {
                unsubscribe?.invoke()
            }
        } finally {
            streamHub.releaseUpstream()
        }
    }

    private fun handleRunSubmission(
        req: LoopbackHttpCodec.ParsedHttpRequest,
        headers: Map<String, String>,
        output: OutputStream,
    ) {
        val payloadObj: JsonObject =
            (if (req.body.isBlank()) buildJsonObject {} else json.parseObjectOrNull(req.body))
                ?: run {
                    respondJson(output, 400, """{"ok":false,"error":"invalid_json"}""")
                    return
                }

        val prompt = payloadObj["prompt"].strOrNull()?.trim().orEmpty()
        if (prompt.isEmpty()) {
            respondJson(output, 400, """{"ok":false,"error":"prompt_required"}""")
            return
        }
        val storedCfg = configStore.getGatewayConfig()
        val modelId = payloadObj["modelId"].strOrNull()
            ?: payloadObj["model"].strOrNull()
            ?: storedCfg.defaultModel
        val explicitBaseUrl = (payloadObj["magpieBaseUrl"].strOrNull()?.trim()
            ?: payloadObj["apiBaseUrl"].strOrNull()?.trim())
            ?.takeIf { it.isNotEmpty() }
        val magpieUrl = explicitBaseUrl ?: storedCfg.apiBaseUrl.trim()
        if (magpieUrl.isEmpty()) {
            val errJson = buildJsonObject {
                put("ok", false)
                put("code", "GATEWAY_UNCONFIGURED")
                put("error", "Gateway apiBaseUrl is not configured. Configure /v1/config first.")
            }.toString()
            respondJson(output, 503, errJson)
            return
        }

        val canReuseStoredKey = explicitBaseUrl == null ||
            HttpOriginGuard.isSameOrigin(explicitBaseUrl, storedCfg.apiBaseUrl)
        val wireName = payloadObj["wireProtocol"].strOrNull()?.takeIf { it.isNotBlank() } ?: storedCfg.wireProtocol.takeIf { canReuseStoredKey }
        val bearer = headers.entries.firstOrNull { it.key.equals("authorization", ignoreCase = true) }
            ?.value?.removePrefix("Bearer ")?.trim()
            ?.takeIf { it.isNotEmpty() && !LoopbackHttpSupport.isMaskedSecretPlaceholder(it) }
            ?: payloadObj["apiKey"].strOrNull()?.trim()
                ?.takeIf { it.isNotEmpty() && !LoopbackHttpSupport.isMaskedSecretPlaceholder(it) }
            ?: storedCfg.apiKey.takeIf { canReuseStoredKey && it.isNotBlank() }
        val asyncBackground = payloadObj["async"].boolOrNull() == true ||
            payloadObj["async"].strOrNull() == "true"

        val runId = LoopbackSessionAndRunRoutes.generateRunId()
        val startSeq = streamHub.publish(
            "run.started",
            buildJsonObject {
                put("runId", runId)
                put("modelId", modelId)
            }.toString(),
        )

        val executeBlock: () -> Pair<Int, String> = {
            onRunWakeAcquire?.invoke()
            try {
                val outcome = wireClient.streamTurn(
                    PhoneDirectWireClient.WireTurnRequest(
                        baseUrl = magpieUrl,
                        apiKey = bearer,
                        modelId = modelId,
                        prompt = prompt,
                        protocol = PhoneDirectWireClient.WireProtocol.resolveEffectiveProtocol(wireName, magpieUrl, modelId),
                    ),
                ) { delta ->
                    streamHub.publish(
                        "run.delta",
                        buildJsonObject {
                            put("runId", runId)
                            put("delta", delta)
                        }.toString(),
                    )
                }

                if (outcome.ok) {
                    val doneJson = buildJsonObject {
                        put("ok", true)
                        put("runId", runId)
                        put("status", "completed")
                        put("modelId", modelId)
                        put("startSeq", startSeq)
                        put(
                            "entries",
                            buildJsonArray {
                                add(
                                    buildJsonObject {
                                        put("role", "assistant")
                                        put("content", outcome.fullText)
                                    },
                                )
                            },
                        )
                    }.toString()
                    runs[runId] = doneJson
                    streamHub.publish("run.completed", doneJson)
                    200 to doneJson
                } else {
                    val failJson = buildJsonObject {
                        put("ok", false)
                        put("runId", runId)
                        put("status", "failed")
                        put("modelId", modelId)
                        put("startSeq", startSeq)
                        put("code", "WIRE_TURN_ERROR")
                        put("error", outcome.errorMessage ?: "Wire turn failed")
                    }.toString()
                    runs[runId] = failJson
                    streamHub.publish("run.failed", failJson)
                    val httpCode = if (outcome.statusCode in 400..599) outcome.statusCode else 502
                    httpCode to failJson
                }
            } finally {
                onRunWakeRelease?.invoke()
            }
        }

        if (asyncBackground) {
            runWorkerPool.execute { runCatching { executeBlock() } }
            val accepted = buildJsonObject {
                put("ok", true)
                put("runId", runId)
                put("status", "running")
                put("startSeq", startSeq)
            }.toString()
            respondJson(output, 202, accepted)
        } else {
            val future = runWorkerPool.submit<Pair<Int, String>> { executeBlock() }
            try {
                val (statusCode, body) = future.get(95, TimeUnit.SECONDS)
                respondJson(output, statusCode, body)
            } catch (_: java.util.concurrent.TimeoutException) {
                future.cancel(true)
                val timeoutBody = buildJsonObject {
                    put("ok", false)
                    put("runId", runId)
                    put("status", "failed")
                    put("code", "RUN_TIMEOUT")
                    put("error", "Synchronous run timed out after 95s.")
                }.toString()
                respondJson(output, 504, timeoutBody)
            }
        }
    }

    private fun respondJson(output: OutputStream, status: Int, body: String, keepAlive: Boolean = false, omitBody: Boolean = false) {
        LoopbackHttpCodec.writeJsonResponse(output, status, body, LOOPBACK_HOST, boundPort, keepAlive, omitBody)
    }

    companion object {
        private const val LOG_TAG = "OsmatLoopback"
        const val LOOPBACK_HOST = "127.0.0.1"
        const val DEFAULT_PORT = 4391
        const val SERVER_VERSION = "2.11.2"
        private const val MAX_STORED_RUNS = 200
        private const val MAX_KEEPALIVE_REQUESTS = 100
        private const val KEEPALIVE_IDLE_TIMEOUT_MS = 12_000
        private const val MAX_ASSET_CACHE_BYTES = 4 * 1024 * 1024
        private val SSE_HEARTBEAT_BYTES = ": heartbeat\n\n".toByteArray(StandardCharsets.UTF_8)

        private fun createCachedAssetLoader(appContext: Context): (String) -> ByteArray? {
            val lock = Any()
            var cachedBytes = 0
            val lru = LinkedHashMap<String, ByteArray>(24, 0.75f, true)
            return { relPath ->
                synchronized(lock) { lru[relPath] } ?: run {
                    val loaded = runCatching {
                        appContext.assets.open("web/$relPath").use { it.readBytes() }
                    }.getOrNull()
                    if (loaded != null && loaded.size <= 1024 * 1024) {
                        synchronized(lock) {
                            val prev = lru.put(relPath, loaded)
                            if (prev != null) cachedBytes -= prev.size
                            cachedBytes += loaded.size
                            val it = lru.entries.iterator()
                            while (cachedBytes > MAX_ASSET_CACHE_BYTES && it.hasNext()) {
                                val eldest = it.next()
                                cachedBytes -= eldest.value.size
                                it.remove()
                            }
                        }
                    }
                    loaded
                }
            }
        }
    }
}
