package dev.tanner.osmat.agenthub

import android.app.KeyguardManager
import android.content.Context
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.privilege.NowPlayingController
import dev.tanner.osmat.privilege.ShizukuStepExecutor
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.File
import java.nio.charset.StandardCharsets
import java.util.UUID

/**
 * Osmat v2.6.4 — Native Android Bidirectional Cross-Device Bridge (`AndroidCrossDeviceBridge.kt`).
 * 1. Phone -> PC native tools (`pc_list_devices`, `pc_control`) delegated to [AndroidCrossDevicePcClient].
 * 2. PC -> Phone guarded responder (`observe`, `act`, `launch`, `termux_exec`, `media`) reusing real
 *    Shizuku (`CashierHardFence` redacted & enforced), embedded Termux POSIX shell, and MediaSession
 *    controls, strictly manual opt-in via `allowRemoteDeviceControl = false` by default.
 * 3. Decoupled mobile-node relay loop delegated to [MobileNodeRelayWorker].
 * Author: Tanner
 */
class AndroidCrossDeviceBridge(
    private val context: Context?,
    private val configStore: SecureConfigStore,
    private val agentHubClient: AgentHubGatewayClient,
    private val posixShell: EmbeddedPosixShell,
    private val shizukuExecutor: ShizukuStepExecutor?,
    private val nowPlayingController: NowPlayingController?,
    private val json: Json = Json { ignoreUnknownKeys = true },
) : AutoCloseable {

    data class CrossDeviceConfig(
        val enablePcControlTools: Boolean = true,
        val enablePhoneControlTools: Boolean = true,
        val allowRemoteDeviceControl: Boolean = false,
        val reuseRunnerForRemoteControl: Boolean = true,
    ) {
        fun toJsonObject(): JsonObject = buildJsonObject {
            put("enablePcControlTools", enablePcControlTools)
            put("enablePhoneControlTools", enablePhoneControlTools)
            put("allowRemoteDeviceControl", allowRemoteDeviceControl)
            put("reuseRunnerForRemoteControl", reuseRunnerForRemoteControl)
        }
    }

    private val configLock = Any()
    private val configFile: File? = context?.filesDir?.let { File(it, "osmat-cross-device.json") }
    private var config: CrossDeviceConfig = loadConfig()
    private val nodeId: String = loadOrCreateNodeId()

    private val pcClient = AndroidCrossDevicePcClient(
        agentHubClient = agentHubClient,
        json = json,
        getConfig = { getConfig() },
    )

    private val relayWorker = MobileNodeRelayWorker(
        nodeId = nodeId,
        configStore = configStore,
        agentHubClient = agentHubClient,
        json = json,
        isRemoteControlAllowed = { getConfig().allowRemoteDeviceControl },
        executeCommand = { action, params -> executeIncomingPhoneCommand(action, params) },
    )

    private fun loadOrCreateNodeId(): String {
        val idFile = context?.filesDir?.let { File(it, "osmat-mobile-node-id.txt") }
        val existing = runCatching { idFile?.takeIf { it.exists() }?.readText(StandardCharsets.UTF_8)?.trim() }.getOrNull()
        if (!existing.isNullOrBlank()) return existing
        val generated = "phone-${UUID.randomUUID().toString().take(12)}"
        runCatching { idFile?.writeText(generated, StandardCharsets.UTF_8) }
        return generated
    }

    private fun loadConfig(): CrossDeviceConfig {
        val file = configFile ?: return CrossDeviceConfig()
        val text = runCatching { if (file.exists()) file.readText(StandardCharsets.UTF_8) else null }.getOrNull()
            ?: return CrossDeviceConfig()
        val obj = runCatching { json.parseToJsonElement(text).asJsonObjectOrNull() }.getOrNull()
            ?: return CrossDeviceConfig()
        return CrossDeviceConfig(
            enablePcControlTools = obj["enablePcControlTools"].asBooleanOrNull() ?: true,
            enablePhoneControlTools = obj["enablePhoneControlTools"].asBooleanOrNull() ?: true,
            allowRemoteDeviceControl = obj["allowRemoteDeviceControl"].asBooleanOrNull() ?: false,
            reuseRunnerForRemoteControl = obj["reuseRunnerForRemoteControl"].asBooleanOrNull() ?: true,
        )
    }

    fun getConfig(): CrossDeviceConfig = synchronized(configLock) { config }

    fun updateConfig(body: JsonObject): CrossDeviceConfig {
        val next = synchronized(configLock) {
            config = CrossDeviceConfig(
                enablePcControlTools = body["enablePcControlTools"].asBooleanOrNull() ?: config.enablePcControlTools,
                enablePhoneControlTools = body["enablePhoneControlTools"].asBooleanOrNull() ?: config.enablePhoneControlTools,
                allowRemoteDeviceControl = body["allowRemoteDeviceControl"].asBooleanOrNull() ?: config.allowRemoteDeviceControl,
                reuseRunnerForRemoteControl = body["reuseRunnerForRemoteControl"].asBooleanOrNull() ?: config.reuseRunnerForRemoteControl,
            )
            config
        }
        runCatching { configFile?.writeText(next.toJsonObject().toString(), StandardCharsets.UTF_8) }
        wakeRelay()
        return next
    }

    fun buildPcControlToolSpecs(): List<PhoneDirectWireClient.AgentToolSpec> =
        pcClient.buildPcControlToolSpecs()

    fun executePcTool(
        name: String,
        args: JsonObject,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): Pair<Boolean, String>? =
        pcClient.executePcTool(name, args, isCancelled, onAbortableConnection)

    fun resolveRemoteControlSession(runnerId: String, deviceName: String): JsonObject =
        pcClient.resolveRemoteControlSession(runnerId, deviceName)

    private fun isDeviceKeyguardLocked(): Boolean {
        if (shizukuExecutor?.controller?.isKeyguardLocked() == true) return true
        val appCtx = context ?: return false
        return runCatching {
            val km = appCtx.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
            km?.isKeyguardLocked == true
        }.getOrDefault(true)
    }

    /** Executes a guarded incoming PC -> Phone control request (CashierHardFence & unlock gates enforced). */
    fun executeIncomingPhoneCommand(action: String, params: JsonObject): JsonObject {
        if (!getConfig().allowRemoteDeviceControl) {
            return buildJsonObject {
                put("ok", false)
                put("code", "REMOTE_DEVICE_CONTROL_DISABLED")
                put("message", "User disabled remote PC control on this Android phone.")
            }
        }
        val cleanAction = action.trim()
        if (cleanAction in setOf("observe", "act", "launch", "termux_exec") && isDeviceKeyguardLocked()) {
            return buildJsonObject {
                put("ok", false)
                put("code", "USER_UNLOCK_REQUIRED")
                put("message", "Device keyguard is locked; unlock phone before remote device actions.")
            }
        }
        return when (cleanAction) {
            "observe" -> {
                val exec = shizukuExecutor ?: return buildJsonObject {
                    put("ok", false); put("code", "SHIZUKU_UNAVAILABLE"); put("message", "Shizuku executor unavailable.")
                }
                val includeShot = params["includeScreenshot"].asBooleanOrNull() == true
                val mode = (params["displayMode"] ?: params["display_mode"]).asStringOrNull()
                CrossDeviceUrlSanitizer.redactIfFenceBlocked(runBlocking { exec.observeScreen(includeShot, displayMode = mode) })
            }
            "launch" -> {
                val exec = shizukuExecutor ?: return buildJsonObject {
                    put("ok", false); put("code", "SHIZUKU_UNAVAILABLE"); put("message", "Shizuku executor unavailable.")
                }
                val pkg = (params["packageName"] ?: params["package_name"]).asStringOrNull()?.trim().orEmpty()
                if (pkg.isEmpty()) return buildJsonObject { put("ok", false); put("code", "PACKAGE_REQUIRED") }
                val mode = (params["displayMode"] ?: params["display_mode"]).asStringOrNull()
                    ?: ShizukuStepExecutor.MODE_MAIN_SCREEN
                val includeShot = params["includeScreenshot"].asBooleanOrNull() == true
                CrossDeviceUrlSanitizer.redactIfFenceBlocked(runBlocking { exec.launchApp(pkg, mode, includeShot) })
            }
            "act" -> {
                val exec = shizukuExecutor ?: return buildJsonObject {
                    put("ok", false); put("code", "SHIZUKU_UNAVAILABLE"); put("message", "Shizuku executor unavailable.")
                }
                val actions = params["actions"].asJsonArrayOrNull()
                    ?.mapNotNull { it.asStringOrNull() }
                    ?: emptyList()
                val includeShot = params["includeScreenshot"].asBooleanOrNull() == true
                CrossDeviceUrlSanitizer.redactIfFenceBlocked(runBlocking { exec.executeActions(actions, includeShot) })
            }
            "termux_exec" -> {
                if (shizukuExecutor?.controller?.isArmed != true) {
                    return buildJsonObject {
                        put("ok", false)
                        put("code", "SHIZUKU_ARM_REQUIRED")
                        put("message", "An armed Shizuku session is required before remote termux_exec.")
                    }
                }
                val cmd = params["command"].asStringOrNull()?.trim().orEmpty()
                if (cmd.isEmpty()) return buildJsonObject { put("ok", false); put("code", "COMMAND_REQUIRED") }
                val res = runBlocking {
                    posixShell.execute(
                        command = cmd,
                        sessionId = "remote-pc-xdev",
                        engine = EmbeddedPosixShell.ENGINE_EMBEDDED_TERMUX,
                        timeoutMs = EmbeddedPosixShell.DEFAULT_TIMEOUT_MS,
                    )
                }
                res.toJson()
            }
            "media" -> {
                val ctrl = nowPlayingController ?: return buildJsonObject {
                    put("ok", false); put("code", "MEDIA_UNAVAILABLE")
                }
                val mediaAction = ((params["mediaAction"] ?: params["action"]).asStringOrNull() ?: "status")
                    .trim().lowercase()
                val raw = if (mediaAction == "status" || mediaAction == "snapshot") {
                    ctrl.snapshotJson()
                } else {
                    val seek = params["seek_position_ms"].asIntOrNull()?.toLong()
                    ctrl.dispatchTransportAction(mediaAction, seek)
                }
                runCatching { json.parseToJsonElement(raw).asJsonObjectOrNull() }.getOrNull()
                    ?: buildJsonObject { put("ok", raw.contains("\"ok\":true")); put("raw", raw.take(2000)) }
            }
            else -> buildJsonObject {
                put("ok", false)
                put("code", "UNSUPPORTED_PHONE_ACTION")
                put("message", "Unsupported action: $cleanAction")
            }
        }
    }

    fun tryHandleLoopbackRoute(
        method: String,
        path: String,
        bodyText: String,
        respond: (Int, String) -> Unit,
    ): Boolean {
        if (method == "GET" && path == "/v1/cross-device/config") {
            respond(200, buildJsonObject { put("ok", true); put("config", getConfig().toJsonObject()) }.toString())
            return true
        }
        if (method == "PUT" && path == "/v1/cross-device/config") {
            val obj = runCatching { json.parseToJsonElement(bodyText).asJsonObjectOrNull() }.getOrNull()
                ?: buildJsonObject {}
            val saved = updateConfig(obj)
            respond(200, buildJsonObject { put("ok", true); put("config", saved.toJsonObject()) }.toString())
            return true
        }
        if (method == "GET" && path == "/v1/cross-device/peers") {
            respond(200, pcClient.buildPeersResponseJson())
            return true
        }
        if (method == "POST" && path == "/v1/cross-device/invoke") {
            handleLoopbackInvoke(bodyText, respond)
            return true
        }
        if (method == "POST" && path == "/v1/remote-control/session") {
            val obj = runCatching { json.parseToJsonElement(bodyText).asJsonObjectOrNull() }.getOrNull()
                ?: buildJsonObject {}
            val runnerId = obj["runnerId"].asStringOrNull().orEmpty()
            val deviceName = obj["deviceName"].asStringOrNull().orEmpty()
            respond(200, resolveRemoteControlSession(runnerId, deviceName).toString())
            return true
        }
        return false
    }

    private fun handleLoopbackInvoke(bodyText: String, respond: (Int, String) -> Unit) {
        val obj = runCatching {
            if (bodyText.isBlank()) null else json.parseToJsonElement(bodyText).asJsonObjectOrNull()
        }.getOrNull() ?: run {
            respond(400, """{"ok":false,"code":"INVALID_JSON","error":"INVALID_JSON","message":"Request body must be a JSON object."}""")
            return
        }
        val toolName = (obj["tool"] ?: obj["name"]).asStringOrNull()?.trim().orEmpty()
        if (toolName.isEmpty()) {
            respond(400, """{"ok":false,"code":"TOOL_REQUIRED","error":"TOOL_REQUIRED","message":"tool name is required."}""")
            return
        }
        if (toolName != "pc_list_devices" && toolName != "pc_control") {
            respond(400, """{"ok":false,"code":"UNSUPPORTED_TOOL","error":"UNSUPPORTED_TOOL","message":"Unsupported cross-device tool: $toolName"}""")
            return
        }
        val rawInput = obj["input"]
        val inputObj = when {
            rawInput == null || rawInput is JsonNull -> buildJsonObject {}
            rawInput is JsonObject -> rawInput
            else -> {
                respond(400, """{"ok":false,"code":"INVALID_INPUT","error":"INVALID_INPUT","message":"input must be a JSON object."}""")
                return
            }
        }
        if (!getConfig().enablePcControlTools) {
            respond(403, """{"ok":false,"code":"CROSS_DEVICE_TOOL_DISABLED","message":"PC control tools are disabled in Settings."}""")
            return
        }
        val (ok, payload) = executePcTool(toolName, inputObj)
            ?: run {
                respond(400, """{"ok":false,"code":"UNSUPPORTED_TOOL","message":"Unsupported tool: $toolName"}""")
                return
            }
        val status = if (ok) {
            200
        } else {
            val parsedErr = runCatching {
                json.parseToJsonElement(payload).asJsonObjectOrNull()
            }.getOrNull()
            val statusPrim = parsedErr?.get("status") as? JsonPrimitive
            val upstreamStatus = if (statusPrim != null && !statusPrim.isString) {
                statusPrim.content.toIntOrNull()
            } else {
                null
            }
            val errCode = parsedErr?.get("code").asStringOrNull()
            if (upstreamStatus != null && upstreamStatus in 400..599) {
                upstreamStatus
            } else {
                when (errCode) {
                    "CROSS_DEVICE_TOOL_DISABLED" -> 403
                    "MISSING_RUNNER_ID",
                    "PROMPT_REQUIRED",
                    "HUB_SESSION_ID_REQUIRED",
                    "INVALID_SESSION_CURSOR",
                    "UNSUPPORTED_ACTION",
                    "INVALID_WORKSPACE",
                    "INVALID_WORKSPACE_ID",
                    -> 400
                    "RUNNER_OFFLINE",
                    "RUNNER_NOT_FOUND",
                    "NO_ONLINE_PHONE_NODE",
                    -> 404
                    "CLIENT_ABORTED" -> 499
                    "UNSUPPORTED_GATEWAY_FEATURE" -> 501
                    else -> 502
                }
            }
        }
        respond(status, payload)
    }

    fun startMobileNodeRelay() = relayWorker.start()

    fun stopMobileNodeRelay() = relayWorker.stop()

    fun wakeRelay() = relayWorker.wake()

    fun suspendRelayForAccountChange() = relayWorker.suspendForAccountChange()

    fun resumeRelayAfterAccountChange() = relayWorker.resumeAfterAccountChange()

    fun resetRelayForAccountChange() = relayWorker.resetForAccountChange()

    internal fun relayResetGeneration(): Long = relayWorker.currentResetGeneration()

    fun setNetworkAvailable(available: Boolean, networkChanged: Boolean = false) =
        relayWorker.setNetworkAvailable(available, networkChanged)

    fun setScreenInteractive(interactive: Boolean) = relayWorker.setScreenInteractive(interactive)

    internal fun handlePollBody(
        pollBodyJson: String,
        encodedNode: String = MobileNodeRelayWorker.encodeSegment(nodeId),
        inline: Boolean = true,
    ): Boolean = relayWorker.handlePollBody(pollBodyJson, encodedNode, inline)

    override fun close() = relayWorker.close()
}
