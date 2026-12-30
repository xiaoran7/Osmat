package dev.tanner.osmat.keepalive

import android.content.Context
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.agenthub.NativeAgentHubKeepAliveStream
import dev.tanner.osmat.dovet.DovetGatewayClient
import dev.tanner.osmat.magpie.MagpieCloudGatewayClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.privilege.EmbeddedTermuxBootstrap
import dev.tanner.osmat.privilege.NowPlayingController
import dev.tanner.osmat.privilege.ShizukuBinderManager
import dev.tanner.osmat.privilege.ShizukuStepExecutor
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import dev.tanner.osmat.push.InterventionNotificationReconciler
import dev.tanner.osmat.push.OsmatPushManager
import dev.tanner.osmat.security.BiometricGuard
import dev.tanner.osmat.security.GatewayModelProfiles
import dev.tanner.osmat.security.NotificationOwnerHandoff
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.File
import java.io.OutputStream
import java.net.Socket
import java.nio.charset.StandardCharsets

/**
 * Dispatcher for Osmat v2.6.5 Android Loopback endpoints (`/v1/android/...`,
 * `/v1/workspaces/files`, `/v1/config`, `/v1/agenthub/...`, `/v3/remote/...`, `/v1/memory`).
 *
 * Author: Tanner
 */
internal class LoopbackV2Routes(
    private val context: Context?,
    private val json: Json,
    private val configStore: SecureConfigStore,
    private val posixShell: EmbeddedPosixShell,
    private val shizukuManager: ShizukuBinderManager,
    private val shizukuExecutor: ShizukuStepExecutor,
    private val nowPlayingController: NowPlayingController?,
    private val agentHubClient: AgentHubGatewayClient,
    private val nativeAgentHubStream: NativeAgentHubKeepAliveStream? = null,
    private val crossDeviceBridge: AndroidCrossDeviceBridge? = null,
    private val magpieClient: MagpieCloudGatewayClient? = null,
    private val dovetClient: DovetGatewayClient? = null,
    private val onQuiesceRemotePcApprovals: (() -> Unit)? = null,
) {

    private val historyReads = LoopbackHistoryReads(agentHubClient)

    private fun hasAgentHubAuthOrOriginChanged(
        previous: SecureConfigStore.AgentHubGatewayConfig,
        next: SecureConfigStore.AgentHubGatewayConfig,
    ): Boolean =
        previous.baseUrl != next.baseUrl ||
            previous.token != next.token ||
            previous.cookie != next.cookie

    private fun willAgentHubAuthOrOriginChange(
        previous: SecureConfigStore.AgentHubGatewayConfig,
        reqBaseUrl: String?,
        reqToken: String?,
        reqCookie: String?,
        clearAuth: Boolean,
    ): Boolean {
        if (clearAuth) return true
        val effToken = reqToken?.takeUnless { LoopbackHttpSupport.isMaskedSecretPlaceholder(it) }?.trim()
        val effCookie = reqCookie?.takeUnless { LoopbackHttpSupport.isMaskedSecretPlaceholder(it) }?.trim()
        val nextBaseUrl = reqBaseUrl?.trim() ?: previous.baseUrl
        val originChanged = reqBaseUrl != null &&
            previous.baseUrl.isNotEmpty() &&
            !HttpOriginGuard.isSameOrigin(previous.baseUrl, reqBaseUrl.trim())
        return originChanged ||
            nextBaseUrl != previous.baseUrl ||
            (!effToken.isNullOrEmpty() && (effToken != previous.token || previous.cookie.isNotEmpty())) ||
            (!effCookie.isNullOrEmpty() && (effCookie != previous.cookie || previous.token.isNotEmpty()))
    }

    private fun quiesceAgentHubAccountState(
        previousHubConfig: SecureConfigStore.AgentHubGatewayConfig? = null,
    ) {
        onQuiesceRemotePcApprovals?.invoke()
        crossDeviceBridge?.suspendRelayForAccountChange()
        agentHubClient.invalidateActiveTransport(accountSwitch = true)
        OsmatPushManager.resetAgentHubSyncState()
        OsmatWorkOverlayManager.resetRemoteAccountState()
        DeepLinkAccountFence.resetForAccountSwitch()
        InterventionNotificationReconciler.resetForAccountSwitch()
        AgentHubFcmPayloadHandler.resetForAccountSwitch(context)
        OsmatPushManager.unregisterCachedTokenAsync(context, previousHubConfig)
    }

    fun tryHandle(
        sock: Socket,
        req: LoopbackHttpCodec.ParsedHttpRequest,
        safeHeaders: Map<String, String>,
        output: OutputStream,
        loopbackHost: String,
        boundPort: Int,
        keepAlive: Boolean = false,
    ): Boolean {
        fun respond(status: Int, body: String, retryAfter: String? = null) {
            LoopbackHttpCodec.writeJsonResponse(
                output,
                status,
                body,
                loopbackHost,
                boundPort,
                keepAlive,
                omitBody = req.method == "HEAD",
                retryAfter = retryAfter,
            )
        }
        fun parseBody(): JsonObject? =
            if (req.body.isBlank()) buildJsonObject {} else json.parseObjectOrNull(req.body)

        val method = req.method
        val path = req.path
        fun historyReadId() = safeHeaders.entries.firstOrNull { it.key.equals("X-Osmat-History-Id", ignoreCase = true) }
            ?.value?.trim().orEmpty()

        when {
            (method == "GET" || method == "HEAD") && path == "/v1/tools" -> {
                val snapshot = OnDeviceToolCatalog.buildSnapshot(
                    configStore = configStore,
                    magpieClient = magpieClient,
                    dovetClient = dovetClient,
                    crossDeviceBridge = crossDeviceBridge,
                    sessionId = req.query["sessionId"],
                    harnessMode = req.query["harnessMode"],
                    permissionPolicy = req.query["permissionPolicy"],
                )
                respond(200, snapshot.toJsonString())
                return true
            }

            method == "GET" && path == "/v1/android/status" -> {
                val hermesInstalled = context?.let(NotificationOwnerHandoff::isLegacyHermesInstalled) ?: false
                val handoffDone = configStore.isHandoffCompleted()
                val body = buildJsonObject {
                    put("ok", true)
                    put("version", LoopbackControlServer.SERVER_VERSION)
                    put("applicationId", NotificationOwnerHandoff.OSMAT_PACKAGE)
                    put("loopbackPort", boundPort)
                    put("shizuku", shizukuManager.refreshState().toJson())
                    val embeddedTermuxSnap = posixShell.termuxBootstrap?.let { bootstrap ->
                        val cur = bootstrap.status()
                        if (cur.state == EmbeddedTermuxBootstrap.STATE_NOT_EXTRACTED) {
                            bootstrap.ensureInstalledAsync()
                        } else {
                            cur
                        }
                    }
                    put(
                        "termux",
                        buildJsonObject {
                            put("installed", embeddedTermuxSnap?.ready == true || embeddedTermuxSnap?.state == EmbeddedTermuxBootstrap.STATE_INSTALLING)
                            put("runCommandGranted", embeddedTermuxSnap?.ready == true)
                            put("prefixAccessible", embeddedTermuxSnap?.ready == true)
                            put("builtinShellReady", true)
                            put("embedded", true)
                            put("state", embeddedTermuxSnap?.state ?: "POSIX_ONLY")
                            if (embeddedTermuxSnap != null) {
                                put("prefixPath", embeddedTermuxSnap.prefixPath)
                            }
                        },
                    )
                    if (embeddedTermuxSnap != null) {
                        put("embeddedTermux", embeddedTermuxSnap.toJson())
                    }
                    put(
                        "terminal",
                        buildJsonObject {
                            put("ready", true)
                            put(
                                "engine",
                                if (embeddedTermuxSnap?.ready == true) EmbeddedPosixShell.ENGINE_EMBEDDED_TERMUX
                                else EmbeddedPosixShell.ENGINE_POSIX,
                            )
                            put("workspaceRoot", posixShell.workspaceRoot.absolutePath)
                        },
                    )
                    put(
                        "power",
                        buildJsonObject {
                            put("vivoOrIqoo", VivoPowerGuide.isVivoDevice())
                            put("cgroupFrozen", VivoPowerGuide.inspectCurrentCgroupFrozen())
                        },
                    )
                    put(
                        "handoff",
                        buildJsonObject {
                            put("hermesInstalled", hermesInstalled)
                            put("suppressDuplicatePush", NotificationOwnerHandoff.shouldSuppressDuplicatePush(hermesInstalled, handoffDone))
                        },
                    )
                    put("config", configStore.getGatewayConfig().toPublicJson())
                }.toString()
                respond(200, body)
                return true
            }

            method == "GET" && path == "/v1/android/shizuku/status" -> {
                val snap = shizukuManager.refreshState()
                respond(200, buildJsonObject { put("ok", true); put("shizuku", snap.toJson()); for ((k, v) in snap.toJson()) put(k, v) }.toString())
                return true
            }

            method == "POST" && path == "/v1/android/shizuku/request-permission" -> {
                val requested = shizukuManager.requestPermission()
                respond(200, buildJsonObject { put("ok", requested); put("dispatched", requested); put("shizuku", shizukuManager.refreshState().toJson()) }.toString())
                return true
            }

            method == "POST" && path == "/v1/android/shizuku/open-app" -> {
                respond(200, buildJsonObject { put("ok", shizukuManager.openShizukuApp()) }.toString())
                return true
            }

            method == "POST" && path == "/v1/android/shizuku/open-wireless-adb" -> {
                respond(200, buildJsonObject { put("ok", shizukuManager.openWirelessDebuggingSettings()) }.toString())
                return true
            }

            (method == "POST" || method == "GET") && path == "/v1/android/shizuku/self-check" -> {
                respond(200, runBlocking { shizukuManager.selfCheck() }.toString())
                return true
            }

            method == "POST" && path == "/v1/android/shizuku/challenge" -> {
                val issued = shizukuManager.controller.issueArmChallenge()
                val pubKey = runCatching { BiometricGuard.ensureHardwareKeyPair().publicKeyDerBase64 }.getOrNull()
                respond(200, buildJsonObject {
                    put("ok", true); put("nonce", issued.nonce); put("timestampMs", issued.timestampMs); put("challengeBase64", issued.challengeBase64)
                    if (pubKey != null) put("publicKeyDerBase64", pubKey)
                }.toString())
                return true
            }

            method == "POST" && path == "/v1/android/shizuku/arm" -> {
                val body = parseBody() ?: run { respond(400, """{"ok":false,"error":"invalid_json"}"""); return true }
                val sigHex = body["signatureHex"].strOrNull()?.trim().orEmpty()
                if (sigHex.isEmpty()) {
                    respond(403, """{"ok":false,"code":"HARDWARE_SIGNATURE_REQUIRED","error":"StrongBox/TEE EC P-256 biometric signatureHex over issued challenge is required."}""")
                    return true
                }
                val result = shizukuManager.armWithSignature(ecdsaSignatureHex = sigHex)
                val status = when {
                    result.ok && result.armed -> 200
                    result.code == "INVALID_ECDSA_SIGNATURE" -> 403
                    else -> 409
                }
                respond(status, buildJsonObject {
                    put("ok", result.ok)
                    put("armed", result.armed)
                    put("armMode", result.armMode)
                    if (!result.code.isNullOrBlank()) put("code", result.code)
                    if (!result.error.isNullOrBlank()) put("error", result.error)
                    put("shizuku", result.snapshot.toJson())
                }.toString())
                return true
            }

            method == "POST" && path == "/v1/android/shizuku/disarm" -> {
                shizukuManager.disarmAndKillSwitch()
                respond(200, buildJsonObject { put("ok", true); put("armed", false); put("shizuku", shizukuManager.refreshState().toJson()) }.toString())
                return true
            }

            (method == "POST" || method == "GET") && path == "/v1/android/shizuku/observe" -> {
                val body = if (method == "POST") parseBody() else buildJsonObject {}
                if (body == null) {
                    respond(400, """{"ok":false,"error":"invalid_json"}""")
                    return true
                }
                val shot = body["includeScreenshot"].boolOrNull()
                    ?: (req.query["screenshot"] == "1" || req.query["includeScreenshot"] == "true")
                val mode = body["displayMode"].strOrNull() ?: req.query["displayMode"]
                val res = runBlocking { shizukuExecutor.observeScreen(includeScreenshot = shot, displayMode = mode) }
                respond(200, res.toString())
                return true
            }

            method == "POST" && path == "/v1/android/shizuku/act" -> {
                val body = parseBody() ?: run {
                    respond(400, """{"ok":false,"error":"invalid_json"}""")
                    return true
                }
                val actions = body["actions"].arrOrNull()
                    ?.mapNotNull { it.strOrNull() }
                    ?: body["action"].strOrNull()?.let(::listOf)
                    ?: emptyList()
                val shot = body["includeScreenshot"].boolOrNull() == true
                val res = runBlocking { shizukuExecutor.executeActions(actions, includeScreenshot = shot, expectedTap = body["expectedTap"]) }
                respond(200, res.toString())
                return true
            }

            method == "POST" && path == "/v1/android/shizuku/launch" -> {
                val body = parseBody() ?: run {
                    respond(400, """{"ok":false,"error":"invalid_json"}""")
                    return true
                }
                val pkg = body["packageName"].strOrNull()
                    ?: body["package"].strOrNull()
                    ?: body["app"].strOrNull().orEmpty()
                val mode = body["displayMode"].strOrNull() ?: ShizukuStepExecutor.MODE_MAIN_SCREEN
                val shot = body["includeScreenshot"].boolOrNull() == true
                val res = runBlocking { shizukuExecutor.launchApp(pkg, mode, shot) }
                respond(200, res.toString())
                return true
            }

            method == "POST" && path == "/v1/android/terminal/exec" -> {
                val body = parseBody() ?: run {
                    respond(400, """{"ok":false,"error":"invalid_json"}""")
                    return true
                }
                val command = body["command"].strOrNull().orEmpty()
                val sessionId = body["sessionId"].strOrNull() ?: EmbeddedPosixShell.DEFAULT_SESSION_ID
                val engine = body["engine"].strOrNull() ?: EmbeddedPosixShell.ENGINE_POSIX
                val timeoutMs = body["timeoutMs"].longOrNull() ?: EmbeddedPosixShell.DEFAULT_TIMEOUT_MS
                val outcome = runBlocking {
                    posixShell.execute(command = command, sessionId = sessionId, engine = engine, timeoutMs = timeoutMs)
                }
                respond(if (outcome.errorCode == "EMPTY_COMMAND") 400 else 200, outcome.toJson().toString())
                return true
            }

            method == "GET" && path == "/v1/android/termux/status" -> {
                val snap = posixShell.termuxBootstrap?.let { bootstrap ->
                    val cur = bootstrap.status()
                    if (cur.state == EmbeddedTermuxBootstrap.STATE_NOT_EXTRACTED) {
                        bootstrap.ensureInstalledAsync()
                    } else {
                        cur
                    }
                }
                respond(
                    200,
                    buildJsonObject {
                        put("ok", true)
                        put("embedded", true)
                        put("installed", snap?.ready == true || snap?.state == EmbeddedTermuxBootstrap.STATE_INSTALLING)
                        put("runCommandGranted", snap?.ready == true)
                        put("prefixAccessible", snap?.ready == true)
                        put("builtinShellReady", true)
                        if (snap != null) {
                            put("embeddedTermux", snap.toJson())
                            for ((k, v) in snap.toJson()) put(k, v)
                        }
                    }.toString(),
                )
                return true
            }

            method == "POST" && path == "/v1/android/termux/open-app" -> {
                respond(
                    410,
                    """{"ok":false,"error":"EXTERNAL_TERMUX_REMOVED","message":"Osmat embeds its own Termux distribution automatically; external com.termux is no longer used."}""",
                )
                return true
            }

            (method == "GET" || method == "POST") && path == "/v1/android/termux/bootstrap" -> {
                val bootstrap = posixShell.termuxBootstrap
                if (bootstrap == null) {
                    respond(
                        503,
                        """{"ok":false,"state":"BOOTSTRAP_UNAVAILABLE","error":"EmbeddedTermuxBootstrap is not attached."}""",
                    )
                    return true
                }
                val st = if (method == "POST") bootstrap.ensureInstalledAsync() else bootstrap.status()
                val httpStatus = when {
                    st.ready -> 200
                    st.state == EmbeddedTermuxBootstrap.STATE_INSTALLING -> 202
                    else -> 503
                }
                respond(
                    httpStatus,
                    buildJsonObject {
                        put("ok", st.ready || st.state == EmbeddedTermuxBootstrap.STATE_INSTALLING)
                        put("embeddedTermux", st.toJson())
                        for ((k, v) in st.toJson()) put(k, v)
                    }.toString(),
                )
                return true
            }

            method == "POST" && path == "/v1/android/termux/exec" -> {
                val body = parseBody() ?: run {
                    respond(400, """{"ok":false,"error":"invalid_json"}""")
                    return true
                }
                val cmd = body["command"].strOrNull().orEmpty()
                val sessionId = body["sessionId"].strOrNull() ?: EmbeddedPosixShell.DEFAULT_SESSION_ID
                val workdir = body["workdir"].strOrNull()
                val timeoutMs = body["timeoutMs"].longOrNull() ?: EmbeddedPosixShell.DEFAULT_TIMEOUT_MS
                val outcome = runBlocking {
                    posixShell.execute(command = cmd, sessionId = sessionId, engine = EmbeddedPosixShell.ENGINE_EMBEDDED_TERMUX, timeoutMs = timeoutMs, workdir = workdir)
                }
                val status = if (outcome.errorCode == "EMPTY_COMMAND" || outcome.errorCode == "INVALID_WORKDIR") 400 else 200
                respond(status, outcome.toJson().toString())
                return true
            }

            method == "GET" && path == "/v1/android/media/status" -> {
                val raw = nowPlayingController?.snapshotJson()
                    ?: """{"notification_access_granted":false,"active_count":0,"now_playing":null,"sessions":[]}"""
                respond(200, raw)
                return true
            }

            method == "POST" && path == "/v1/android/media/action" -> {
                val body = parseBody() ?: run {
                    respond(400, """{"ok":false,"error":"invalid_json"}""")
                    return true
                }
                val action = body["action"].strOrNull().orEmpty()
                val seek = body["seekPositionMs"].longOrNull()
                val raw = nowPlayingController?.dispatchTransportAction(action, seek)
                    ?: """{"ok":false,"error":"MEDIA_CONTROLLER_UNAVAILABLE"}"""
                respond(200, raw)
                return true
            }

            method == "GET" && path == "/v1/workspaces/files" -> {
                val rootDir = WorkspacePathGuard.canonicalizeRoot(posixShell.workspaceRoot) ?: run {
                    respond(500, """{"ok":false,"error":"workspace_root_unavailable"}""")
                    return true
                }
                val rootPrefix = WorkspacePathGuard.rootPrefix(rootDir)
                val readFile = req.query["readFile"].orEmpty()
                if (readFile.isNotBlank()) {
                    val (file, _) = WorkspacePathGuard.resolveWorkspacePath(posixShell.workspaceRoot, readFile, allowRoot = false)
                    if (file == null || !file.isFile) {
                        respond(404, """{"ok":false,"path":"","content":"文件不存在或超出工作区范围","truncated":false}""")
                        return true
                    }
                    val maxBytes = 131_072
                    val buf = ByteArray(maxBytes + 1)
                    var totalRead = 0
                    file.inputStream().use { ins ->
                        while (totalRead < buf.size) {
                            val n = ins.read(buf, totalRead, buf.size - totalRead)
                            if (n <= 0) break
                            totalRead += n
                        }
                    }
                    val truncated = totalRead > maxBytes
                    val text = String(buf, 0, minOf(totalRead, maxBytes), StandardCharsets.UTF_8)
                    val relPath = file.path.removePrefix(rootPrefix).replace('\\', '/')
                    respond(200, buildJsonObject {
                        put("ok", true); put("path", relPath); put("content", text); put("truncated", truncated)
                    }.toString())
                    return true
                }
                val (subDir, _) = WorkspacePathGuard.resolveWorkspacePath(posixShell.workspaceRoot, req.query["subPath"].orEmpty(), allowRoot = true)
                if (subDir == null || !subDir.isDirectory) {
                    respond(400, """{"ok":false,"files":[]}""")
                    return true
                }
                val items = subDir.listFiles().orEmpty()
                    .mapNotNull { item -> WorkspacePathGuard.resolveConfinedChild(rootDir, item)?.let { item to it } }
                    .sortedWith(
                        compareByDescending<Pair<File, WorkspacePathGuard.ConfinedChild>> { it.second.canonicalFile.isDirectory }
                            .thenBy { it.first.name.lowercase() },
                    )
                    .take(200)
                val filesJson = buildJsonArray {
                    for ((item, confined) in items) {
                        val canon = confined.canonicalFile
                        val isDir = canon.isDirectory
                        add(buildJsonObject {
                            put("name", item.name)
                            put("path", confined.relativePath)
                            put("isDir", isDir)
                            put("sizeBytes", if (isDir) 0L else canon.length())
                        })
                    }
                }
                respond(200, buildJsonObject { put("ok", true); put("files", filesJson) }.toString())
                return true
            }

            method == "GET" && path == "/v1/config" -> {
                val cfg = configStore.getGatewayConfig().toPublicJson()
                respond(200, buildJsonObject { put("ok", true); put("config", cfg); for ((k, v) in cfg) put(k, v) }.toString())
                return true
            }

            (method == "POST" || method == "PUT") && path == "/v1/config" -> {
                val body = parseBody() ?: run {
                    respond(400, """{"ok":false,"error":"invalid_json"}""")
                    return true
                }
                val profilePatches = GatewayModelProfiles.parsePatchesFromJson(body["modelProfiles"])
                if (profilePatches != null && profilePatches.size > GatewayModelProfiles.MAX_PROFILES) {
                    respond(400, """{"ok":false,"error":"too_many_model_profiles","message":"最多保存 ${GatewayModelProfiles.MAX_PROFILES} 个模型服务商配置，请先删除不用的配置"}""")
                    return true
                }
                // Runs first: it aborts when stored secrets are unreadable, before any AgentHub state changes.
                configStore.saveGatewayConfig(
                    apiBaseUrl = body["apiBaseUrl"].strOrNull(),
                    apiKey = body["apiKey"].strOrNull(),
                    wireProtocol = body["wireProtocol"].strOrNull(),
                    defaultModel = body["defaultModel"].strOrNull(),
                    startInstruction = body["startInstruction"].strOrNull(),
                    clearApiKey = body["clearApiKey"].boolOrNull() == true,
                    modelProfiles = profilePatches,
                    activeModelProfileId = body["activeModelProfileId"].strOrNull(),
                )
                if (body.containsKey("agentHubBaseUrl") ||
                    body.containsKey("agentHubToken") ||
                    body.containsKey("agentHubCookie") ||
                    body.containsKey("agentHubCfClientId") ||
                    body.containsKey("agentHubCfClientSecret") ||
                    body["clearAgentHubAuth"].boolOrNull() == true
                ) {
                    val prevHub = configStore.getAgentHubConfig()
                    val reqBaseUrl = body["agentHubBaseUrl"].strOrNull()
                    val reqToken = body["agentHubToken"].strOrNull()
                    val reqCookie = body["agentHubCookie"].strOrNull()
                    val clearAuth = body["clearAgentHubAuth"].boolOrNull() == true
                    val willChange = willAgentHubAuthOrOriginChange(
                        previous = prevHub,
                        reqBaseUrl = reqBaseUrl,
                        reqToken = reqToken,
                        reqCookie = reqCookie,
                        clearAuth = clearAuth,
                    )
                    if (willChange) {
                        quiesceAgentHubAccountState(prevHub)
                        try {
                            configStore.saveAgentHubConfig(
                                baseUrl = reqBaseUrl,
                                token = reqToken,
                                cookie = reqCookie,
                                cfClientId = body["agentHubCfClientId"].strOrNull(),
                                cfClientSecret = body["agentHubCfClientSecret"].strOrNull(),
                                clearAuth = clearAuth,
                            )
                            agentHubClient.invalidateActiveTransport(accountSwitch = true)
                        } finally {
                            crossDeviceBridge?.resumeRelayAfterAccountChange()
                        }
                    } else {
                        val nextHub = configStore.saveAgentHubConfig(
                            baseUrl = reqBaseUrl,
                            token = reqToken,
                            cookie = reqCookie,
                            cfClientId = body["agentHubCfClientId"].strOrNull(),
                            cfClientSecret = body["agentHubCfClientSecret"].strOrNull(),
                            clearAuth = clearAuth,
                        )
                        if (hasAgentHubAuthOrOriginChanged(prevHub, nextHub)) {
                            quiesceAgentHubAccountState(prevHub)
                            crossDeviceBridge?.resumeRelayAfterAccountChange()
                        } else {
                            agentHubClient.invalidateActiveTransport(accountSwitch = false)
                            crossDeviceBridge?.wakeRelay()
                        }
                    }
                    nativeAgentHubStream?.refreshConnection(clearBuffer = true)
                }
                val saved = configStore.getGatewayConfig().toPublicJson()
                magpieClient?.clearDashboardCache()
                respond(200, buildJsonObject { put("ok", true); put("config", saved); for ((k, v) in saved) put(k, v) }.toString())
                return true
            }

            method == "GET" && path == "/v1/agenthub/status" -> {
                val status = agentHubClient.statusProbeResult()
                respond(200, status.body.toString(), retryAfter = status.retryAfter)
                return true
            }

            method == "POST" && path == "/v1/agenthub/login" -> {
                val body = parseBody() ?: run {
                    respond(400, """{"ok":false,"error":"invalid_json"}""")
                    return true
                }
                val prevHub = configStore.getAgentHubConfig()
                var relaySuspended = false
                val res = try {
                    agentHubClient.login(
                        baseUrlOverride = body["baseUrl"].strOrNull(),
                        email = body["email"].strOrNull().orEmpty(),
                        password = body["password"].strOrNull().orEmpty(),
                        cfClientId = body["cfClientId"].strOrNull(),
                        cfClientSecret = body["cfClientSecret"].strOrNull(),
                        beforeSave = { nextHub ->
                            val prevToUnregister = if (hasAgentHubAuthOrOriginChanged(prevHub, nextHub)) prevHub else null
                            quiesceAgentHubAccountState(prevToUnregister)
                            relaySuspended = true
                        },
                    )
                } finally {
                    if (relaySuspended) {
                        crossDeviceBridge?.resumeRelayAfterAccountChange()
                    }
                }
                if (res.ok) {
                    nativeAgentHubStream?.refreshConnection(clearBuffer = true)
                }
                respond(res.status, res.bodyJson, retryAfter = res.retryAfter)
                return true
            }

            OnDeviceFileAndSkillTools.tryHandleSkillsRoute(configStore, method, path, req.body) { st, payload -> respond(st, payload) } -> {
                return true
            }

            crossDeviceBridge?.tryHandleLoopbackRoute(method, path, req.body) { st, payload, retryAfter ->
                respond(st, payload, retryAfter = retryAfter)
            } == true -> {
                return true
            }

            method == "POST" && path == "/v1/agenthub/logout" -> {
                val prevHub = configStore.getAgentHubConfig()
                quiesceAgentHubAccountState(prevHub)
                try {
                    agentHubClient.logout()
                } finally {
                    crossDeviceBridge?.resumeRelayAfterAccountChange()
                }
                nativeAgentHubStream?.refreshConnection(clearBuffer = true)
                respond(200, """{"ok":true,"authenticated":false}""")
                return true
            }

            method == "GET" && path == "/v3/remote/stream" -> {
                sock.soTimeout = 0
                val lastId = safeHeaders.entries.firstOrNull { it.key.equals("last-event-id", ignoreCase = true) }?.value
                val forwardQuery = LoopbackHttpCodec.stripQueryParam(req.rawQuery, "osmat_token")
                val relay = nativeAgentHubStream
                val parsedQuery = NativeAgentHubKeepAliveStream.parseRelayQuery(forwardQuery)
                val afterCursor = parsedQuery.afterCursor ?: lastId
                val canServeFromNativeRelay = parsedQuery.relayAllowed && relay != null && relay.isRunning
                fun respondCooldownIfActive(): Boolean {
                    val cooldownSec = relay?.activeCooldownRetryAfterSeconds() ?: return false
                    respond(
                        429,
                        """{"ok":false,"error":"RATE_LIMITED","code":"RATE_LIMITED","message":"AgentHub stream is cooling down after upstream rate limit."}""",
                        retryAfter = cooldownSec.toString(),
                    )
                    return true
                }
                if (respondCooldownIfActive()) return true
                if (canServeFromNativeRelay) {
                    if (relay.serveClientStream(
                            afterCursor = afterCursor,
                            clientOutput = output,
                            loopbackHost = loopbackHost,
                            boundPort = boundPort,
                            requestedEpoch = parsedQuery.requestedEpoch,
                        )
                    ) {
                        return true
                    }
                    if (respondCooldownIfActive()) return true
                }
                agentHubClient.proxySseStream(forwardQuery, lastId, output, loopbackHost, boundPort)
                return true
            }

            AgentHubGatewayClient.isDesktopStream(method, path) -> {
                val desktopPath = AgentHubGatewayClient.normalizeRemoteV3Path(path)
                if (desktopPath == null || !AgentHubGatewayClient.isDesktopStream(method, desktopPath)) {
                    respond(400, """{"ok":false,"error":"INVALID_REMOTE_PATH"}""")
                    return true
                }
                sock.soTimeout = 0
                sock.tcpNoDelay = true
                agentHubClient.proxySseStream(req.rawQuery, null, output, loopbackHost, boundPort, desktopPath)
                return true
            }

            method == "POST" && path == "/v1/agenthub/history/cancel" -> {
                historyReads.cancel(historyReadId())
                respond(200, """{"ok":true}""")
                return true
            }

            path.startsWith("/v3/remote/") -> {
                val normalizedPath = AgentHubGatewayClient.normalizeRemoteV3Path(path)
                if (normalizedPath == null) {
                    respond(
                        400,
                        """{"ok":false,"error":"INVALID_REMOTE_PATH","message":"Path traversal outside /v3/remote/ is forbidden."}""",
                    )
                    return true
                }
                val forwardQuery = LoopbackHttpCodec.stripQueryParam(req.rawQuery, "osmat_token")
                val pathWithQuery = if (forwardQuery.isNotEmpty()) "$normalizedPath?$forwardQuery" else normalizedPath
                val reqBody = if (method == "POST" || method == "PUT" || method == "PATCH") req.body else null
                if (method == "POST" && normalizedPath == "/v3/remote/push/fcm/register") {
                    OsmatPushManager.awaitPendingFcmOps()
                }
                val res = historyReads.proxy(method, pathWithQuery, reqBody, historyReadId())
                respond(res.status, res.bodyJson, retryAfter = res.retryAfter)
                return true
            }

            method == "GET" && path == "/v1/memory" -> {
                val mem = configStore.readMemoryMd()
                val usr = configStore.readUserMd()
                respond(
                    200,
                    buildJsonObject {
                        put("ok", true)
                        put("memoryMd", mem)
                        put("memoryChars", mem.length)
                        put("memoryMaxChars", SecureConfigStore.MAX_MEMORY_CHARS)
                        put("userMd", usr)
                        put("userChars", usr.length)
                        put("userMaxChars", SecureConfigStore.MAX_USER_CHARS)
                    }.toString(),
                )
                return true
            }

            (method == "POST" || method == "PUT") && path == "/v1/memory" -> {
                val body = parseBody() ?: run {
                    respond(400, """{"ok":false,"error":"invalid_json"}""")
                    return true
                }
                if (body.containsKey("target") || body.containsKey("operation")) {
                    val res = configStore.manageMemory(
                        target = body["target"].strOrNull() ?: "memory",
                        operation = body["operation"].strOrNull() ?: "write",
                        content = body["content"].strOrNull().orEmpty(),
                        oldText = body["oldText"].strOrNull().orEmpty(),
                    )
                    val ok = res["ok"].boolOrNull() == true
                    respond(if (ok) 200 else 400, res.toString())
                    return true
                }
                val nextMem = body["memoryMd"].strOrNull()
                val nextUsr = body["userMd"].strOrNull()
                if (nextMem != null && nextMem.length > SecureConfigStore.MAX_MEMORY_CHARS) {
                    val msg = "MEMORY.md length (${nextMem.length}) exceeds cap (${SecureConfigStore.MAX_MEMORY_CHARS} chars)."
                    respond(400, buildJsonObject { put("ok", false); put("error", msg) }.toString())
                    return true
                }
                if (nextUsr != null && nextUsr.length > SecureConfigStore.MAX_USER_CHARS) {
                    val msg = "USER.md length (${nextUsr.length}) exceeds cap (${SecureConfigStore.MAX_USER_CHARS} chars)."
                    respond(400, buildJsonObject { put("ok", false); put("error", msg) }.toString())
                    return true
                }
                nextMem?.let { memText ->
                    configStore.writeMemoryMd(memText).onFailure { err ->
                        respond(400, buildJsonObject { put("ok", false); put("error", err.message ?: "memory_cap_exceeded") }.toString())
                        return true
                    }
                }
                nextUsr?.let { usrText ->
                    configStore.writeUserMd(usrText).onFailure { err ->
                        respond(400, buildJsonObject { put("ok", false); put("error", err.message ?: "user_cap_exceeded") }.toString())
                        return true
                    }
                }
                val mem = configStore.readMemoryMd()
                val usr = configStore.readUserMd()
                respond(200, buildJsonObject {
                    put("ok", true); put("memoryMd", mem); put("memoryChars", mem.length); put("userMd", usr); put("userChars", usr.length)
                }.toString())
                return true
            }
        }
        return false
    }
}
