package dev.tanner.osmat.agenthub

import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.parseObjectOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.UUID

/**
 * Phone -> PC AgentHub protocol adapter for [AndroidCrossDeviceBridge]:
 * `pc_list_devices`, `pc_control` (`system_status`, `dispatch_session`, `remote_control_info`),
 * `/v1/cross-device/peers`, and runner-backed Remote Control session resolution.
 *
 * Author: Tanner
 */
internal class AndroidCrossDevicePcClient(
    private val agentHubClient: AgentHubGatewayClient,
    private val json: Json,
    private val getConfig: () -> AndroidCrossDeviceBridge.CrossDeviceConfig,
) {

    internal data class PcToolExecutionResult(val ok: Boolean, val bodyJson: String, val httpStatus: Int? = null, val retryAfter: String? = null)

    internal data class RemoteControlSessionOutcome(val status: Int, val payload: JsonObject, val retryAfter: String? = null)

    fun buildPcControlToolSpecs(): List<PhoneDirectWireClient.AgentToolSpec> {
        if (!getConfig().enablePcControlTools) return emptyList()
        return listOf(
            buildToolSpec(
                name = "pc_list_devices",
                desc = "List same-account online PCs running Osmat / osmat-runner, including workspaces and available agents.",
                props = emptyMap(),
                required = emptyList(),
            ),
            buildToolSpec(
                name = "pc_control",
                desc = "dispatch_session starts or continues a PC task, cancel_session (or interrupt) stops an active turn. For queued or indeterminate tasks use read_session with commandId to check acceptance before retrying. Read replies by cursor and append matching segments in order.",
                props = mapOf(
                    "runnerId" to ("string" to "Target PC runnerId from pc_list_devices"),
                    "action" to ("string" to "system_status | dispatch_session | read_session | cancel_session | interrupt | remote_control_info"),
                    "after" to ("integer" to "For read_session use the cursor from dispatch or the last read"),
                    "commandId" to ("string" to "For read_session pass the commandId of a queued dispatch"),
                    "prompt" to ("string" to "Task prompt when action=dispatch_session"),
                    "hubSessionId" to ("string" to "Existing hubSessionId when continuing, reading, or canceling a remote session"),
                    "workspacePath" to ("string" to "Target PC ws-* workspace ID or label when creating a new session"),
                    "agent" to ("string" to "Optional PC engine: codex, claude, or osmat"),
                ),
                required = listOf("runnerId", "action"),
            ),
        )
    }

    fun executePcTool(
        name: String,
        args: JsonObject,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): Pair<Boolean, String>? =
        executePcToolResult(name, args, isCancelled, onAbortableConnection)?.let { it.ok to it.bodyJson }

    fun executePcToolResult(
        name: String,
        args: JsonObject,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): PcToolExecutionResult? {
        if (name != "pc_list_devices" && name != "pc_control") return null
        if (!getConfig().enablePcControlTools) {
            return PcToolExecutionResult(
                ok = false,
                bodyJson = """{"ok":false,"code":"CROSS_DEVICE_TOOL_DISABLED","message":"PC control tools are disabled in Settings."}""",
                httpStatus = 403,
            )
        }
        if (name == "pc_list_devices") {
            val res = agentHubClient.proxyJson(
                "GET", "/v3/remote/sessions", null,
                isCancelled = isCancelled,
                onAbortableConnection = onAbortableConnection,
            )
            if (!res.ok) {
                return gatewayErrorResult(res, "Failed to list remote PC devices (HTTP ${res.status}).")
            }
            val runners = json.parseObjectOrNull(res.bodyJson)?.get("runners").asJsonArrayOrNull()
                ?: return PcToolExecutionResult(false, """{"ok":false,"code":"INVALID_SESSIONS_SNAPSHOT"}""", 502)
            val body = buildJsonArray {
                for (item in runners) {
                    val runner = item.asJsonObjectOrNull() ?: continue
                    val hello = runner["hello"].asJsonObjectOrNull()
                    add(buildJsonObject {
                        put("runnerId", AndroidCrossDeviceWorkspaceResolver.extractRunnerId(runner))
                        put("online", runner["online"].asBooleanOrNull() == true)
                        AndroidCrossDeviceWorkspaceResolver.extractDeviceNameElement(runner, hello)
                            ?.let { put("device_name", it) }
                        AndroidCrossDeviceWorkspaceResolver.extractWorkspacesArray(runner, hello)
                            ?.let { put("workspaces", it) }
                        AndroidCrossDeviceWorkspaceResolver.extractWorkspaceLabels(runner, hello)
                            ?.let { put("workspace_labels", it) }
                        AndroidCrossDeviceWorkspaceResolver.extractAvailableAgents(runner, hello)
                            ?.let { put("available_agents", it) }
                    })
                }
            }.toString()
            return PcToolExecutionResult(true, body, 200)
        }
        val runnerId = (args["runnerId"] ?: args["runner_id"]).asStringOrNull()?.trim().orEmpty()
        val action = args["action"].asStringOrNull()?.trim().orEmpty().ifEmpty { "system_status" }
        if (runnerId.isEmpty()) {
            return PcToolExecutionResult(
                ok = false,
                bodyJson = """{"ok":false,"code":"MISSING_RUNNER_ID","message":"runnerId is required. Call pc_list_devices first."}""",
                httpStatus = 400,
            )
        }
        val encoded = MobileNodeRelayWorker.encodeSegment(runnerId)
        return when (action) {
            "read_session" -> {
                val hub = (args["hubSessionId"] ?: args["hub_session_id"]).asStringOrNull()?.trim().orEmpty()
                val after = when (val rawAfter = args["after"]) {
                    null, JsonNull -> 0L
                    is JsonPrimitive -> if (rawAfter.isString) -1L else rawAfter.content.toLongOrNull() ?: -1L
                    else -> -1L
                }
                if (hub.isEmpty() || after !in 0L..9_007_199_254_740_991L) {
                    return PcToolExecutionResult(
                        ok = false,
                        bodyJson = """{"ok":false,"code":"INVALID_SESSION_CURSOR","message":"Provide hubSessionId and a non-negative cursor."}""",
                        httpStatus = 400,
                    )
                }
                val commandId = args["commandId"].asStringOrNull()?.trim().orEmpty()
                val path = "/v3/remote/sessions/$encoded/${MobileNodeRelayWorker.encodeSegment(hub)}/replies?after=$after"
                val query = if (commandId.isEmpty()) "" else "&commandId=${MobileNodeRelayWorker.encodeSegment(commandId)}"
                val page = agentHubClient.proxyJson(
                    "GET", path + query, null,
                    isCancelled = isCancelled,
                    onAbortableConnection = onAbortableConnection,
                )
                if (!page.ok) {
                    return gatewayErrorResult(page, "Cannot read the delegated session.")
                }
                val receipt = json.parseObjectOrNull(page.bodyJson)
                    ?: return PcToolExecutionResult(false, """{"ok":false,"code":"GATEWAY_INVALID_CURSOR","message":"Gateway returned malformed read_session payload."}""", 502)
                val cursorPrim = receipt["cursor"] as? JsonPrimitive
                val returnedCursor = if (cursorPrim != null && !cursorPrim.isString) cursorPrim.content.toLongOrNull() else null
                if (returnedCursor == null || returnedCursor !in 0L..9_007_199_254_740_991L) {
                    return PcToolExecutionResult(false, """{"ok":false,"code":"GATEWAY_INVALID_CURSOR","message":"Gateway returned an invalid session cursor."}""", 502)
                }
                val resetPrim = receipt["reset"] as? JsonPrimitive
                val isReset = resetPrim != null && !resetPrim.isString && resetPrim.content == "true"
                if (returnedCursor < after && !isReset) {
                    return PcToolExecutionResult(false, """{"ok":false,"code":"CURSOR_REGRESSION","message":"Gateway returned regressive session cursor $returnedCursor < $after."}""", 502)
                }
                if (commandId.isNotEmpty()) {
                    if (receipt["commandId"].asStringOrNull() != commandId || receipt["status"].asStringOrNull().isNullOrBlank()) {
                        return PcToolExecutionResult(false, """{"ok":false,"code":"COMMAND_STATUS_UNAVAILABLE"}""", 502)
                    }
                }
                val enriched = buildJsonObject {
                    for ((key, value) in receipt) put(key, value)
                    put("runnerId", runnerId)
                    put("hubSessionId", hub)
                }
                PcToolExecutionResult(true, enriched.toString(), 200)
            }
            "system_status" -> executeSystemStatus(runnerId, encoded, isCancelled, onAbortableConnection)
            "remote_control_info" -> {
                val outcome = resolveRemoteControlSessionOutcome(runnerId, runnerId, isCancelled, onAbortableConnection)
                val ok = outcome.payload["ok"].asBooleanOrNull() == true
                PcToolExecutionResult(
                    ok = ok,
                    bodyJson = outcome.payload.toString(),
                    httpStatus = outcome.status.takeIf { it in 400..599 },
                    retryAfter = outcome.retryAfter,
                )
            }
            "dispatch_session" -> executeDispatchSession(runnerId, encoded, args, isCancelled, onAbortableConnection)
            "cancel_session", "interrupt" -> executeCancelSession(runnerId, encoded, args, isCancelled, onAbortableConnection)
            else -> PcToolExecutionResult(false, """{"ok":false,"code":"UNSUPPORTED_ACTION","message":"Unsupported pc_control action: $action"}""", 400)
        }
    }

    private fun gatewayErrorResult(
        res: AgentHubGatewayClient.GatewayCallResult,
        defaultMessage: String,
        codeOverride: String? = null,
        fallbackCode: String? = null,
        httpStatus: Int = res.status,
    ): PcToolExecutionResult = AndroidCrossDeviceResponseSupport.gatewayErrorResult(
        json = json,
        res = res,
        defaultMessage = defaultMessage,
        codeOverride = codeOverride,
        fallbackCode = fallbackCode,
        httpStatus = httpStatus,
    )

    private fun executeSystemStatus(
        runnerId: String,
        encodedRunnerId: String,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): PcToolExecutionResult {
        val res = agentHubClient.proxyJson(
            "GET", "/v3/remote/runners/$encodedRunnerId/system", null,
            isCancelled = isCancelled,
            onAbortableConnection = onAbortableConnection,
        )
        if (res.status == 501) {
            return gatewayErrorResult(
                res = res,
                defaultMessage = "Target runner or gateway does not support /v3/remote/runners/:id/system telemetry.",
                codeOverride = "UNSUPPORTED_GATEWAY_FEATURE",
                httpStatus = 501,
            )
        }
        if (res.status == 404) {
            return gatewayErrorResult(
                res = res,
                defaultMessage = "Target runner \"$runnerId\" was not found.",
                fallbackCode = "RUNNER_NOT_FOUND",
                httpStatus = 404,
            )
        }
        if (!res.ok) {
            return gatewayErrorResult(
                res = res,
                defaultMessage = "Failed to fetch system telemetry for runner \"$runnerId\" (HTTP ${res.status}).",
            )
        }
        return PcToolExecutionResult(
            ok = true,
            bodyJson = AndroidCrossDeviceResponseSupport.serializeBoundedSystemStatus(json, res.bodyJson),
            httpStatus = 200,
        )
    }

    private data class ResolvedRunnerTarget(val targetRunner: JsonObject, val hello: JsonObject?, val hostGen: String, val cursor: Long)

    private fun resolveOnlineRunnerTarget(
        runnerId: String,
        existingHubId: String,
        isCancelled: (() -> Boolean)?,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): Pair<ResolvedRunnerTarget?, PcToolExecutionResult?> {
        val snapRes = agentHubClient.proxyJson(
            "GET", "/v3/remote/sessions", null,
            isCancelled = isCancelled,
            onAbortableConnection = onAbortableConnection,
        )
        if (!snapRes.ok) {
            return null to gatewayErrorResult(snapRes, "Failed to query remote sessions (HTTP ${snapRes.status}).")
        }
        val snapRoot = runCatching { json.parseToJsonElement(snapRes.bodyJson).asJsonObjectOrNull() }.getOrNull()
            ?: return null to PcToolExecutionResult(false, """{"ok":false,"code":"INVALID_SESSIONS_SNAPSHOT","message":"Malformed /v3/remote/sessions response."}""", 502)

        val targetRunner = snapRoot["runners"].asJsonArrayOrNull().orEmpty().firstNotNullOfOrNull { elem ->
            val ro = elem.asJsonObjectOrNull() ?: return@firstNotNullOfOrNull null
            val rid = ro["runner_id"].asStringOrNull() ?: ro["id"].asStringOrNull()
            if (rid == runnerId) ro else null
        }
        if (targetRunner == null || targetRunner["online"].asBooleanOrNull() != true) {
            return null to PcToolExecutionResult(false, """{"ok":false,"code":"RUNNER_OFFLINE","message":"Target PC '$runnerId' is offline or unreachable."}""", 404)
        }

        val hello = targetRunner["hello"].asJsonObjectOrNull()
        val sessionHostGen = if (existingHubId.isNotEmpty()) {
            snapRoot["sessions"].asJsonArrayOrNull().orEmpty().firstNotNullOfOrNull { elem ->
                val so = elem.asJsonObjectOrNull() ?: return@firstNotNullOfOrNull null
                val binding = so["binding"].asJsonObjectOrNull()
                val sid = binding?.get("hub_session_id").asStringOrNull()
                    ?: so["hub_session_id"].asStringOrNull()
                    ?: so["hubSessionId"].asStringOrNull()
                if (sid == existingHubId && so["runner_id"].asStringOrNull() == runnerId) {
                    binding?.get("host_generation").asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                        ?: so["host_generation"].asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                } else {
                    null
                }
            }
        } else {
            null
        }
        val hostGen = hello?.get("host_generation").asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            ?: targetRunner["host_generation"].asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            ?: targetRunner["hostGeneration"].asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            ?: sessionHostGen
            ?: return null to PcToolExecutionResult(false, """{"ok":false,"code":"MISSING_HOST_GENERATION","message":"Runner '$runnerId' did not advertise host_generation in hello."}""", 502)

        val cursor = snapRoot["cursor"].asStringOrNull()?.toLongOrNull()?.takeIf { it >= 0L } ?: 0L
        return ResolvedRunnerTarget(targetRunner, hello, hostGen, cursor) to null
    }

    private fun submitRunnerCommand(
        runnerId: String,
        encodedRunnerId: String,
        hubId: String,
        cmdId: String,
        cursor: Long,
        cmdBody: String,
        isCancelled: (() -> Boolean)?,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
        workspaceId: String? = null,
    ): PcToolExecutionResult {
        val res = agentHubClient.proxyJson(
            "POST", "/v3/remote/runners/$encodedRunnerId/commands", cmdBody,
            isCancelled = isCancelled,
            onAbortableConnection = onAbortableConnection,
        )
        if (!res.ok && res.status == 499) {
            val abortBody = json.parseObjectOrNull(res.bodyJson)
            if (abortBody != null && abortBody["pre_send_abort"].asBooleanOrNull() == true) {
                return PcToolExecutionResult(
                    ok = false,
                    bodyJson = buildJsonObject {
                        put("ok", false)
                        put("code", abortBody["code"].asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() } ?: "CLIENT_ABORTED")
                        put("message", abortBody["message"].asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() } ?: "Request cancelled by caller.")
                    }.toString(),
                    httpStatus = 499,
                )
            }
        }
        if (!res.ok && !isIndeterminateStatus(res.status)) {
            return gatewayErrorResult(res, "Runner command rejected by gateway (HTTP ${res.status}).")
        }
        return AndroidCrossDeviceReceiptParser.parseCommandReceipt(
            res = res,
            json = json,
            runnerId = runnerId,
            hubId = hubId,
            cmdId = cmdId,
            cursor = cursor,
            workspaceId = workspaceId,
        )
    }

    private fun executeCancelSession(
        runnerId: String,
        encodedRunnerId: String,
        args: JsonObject,
        isCancelled: (() -> Boolean)?,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): PcToolExecutionResult {
        val hubId = (args["hubSessionId"] ?: args["hub_session_id"]).asStringOrNull()?.trim().orEmpty()
        if (hubId.isEmpty()) {
            return PcToolExecutionResult(false, """{"ok":false,"code":"HUB_SESSION_ID_REQUIRED","message":"hubSessionId is required for cancel_session."}""", 400)
        }
        val (resolved, err) = resolveOnlineRunnerTarget(runnerId, hubId, isCancelled, onAbortableConnection)
        if (resolved == null) return err ?: PcToolExecutionResult(false, """{"ok":false,"code":"RUNNER_OFFLINE"}""", 404)
        val cmdId = "mob-${System.currentTimeMillis()}-${UUID.randomUUID().toString().take(6)}"
        val cmdBody = buildJsonObject {
            put("client_cmd_id", cmdId)
            put("hub_session_id", hubId)
            put("host_generation", resolved.hostGen)
            put("command", buildJsonObject { put("action", "interrupt") })
        }.toString()
        return submitRunnerCommand(runnerId, encodedRunnerId, hubId, cmdId, resolved.cursor, cmdBody, isCancelled, onAbortableConnection)
    }

    private fun executeDispatchSession(
        runnerId: String,
        encodedRunnerId: String,
        args: JsonObject,
        isCancelled: (() -> Boolean)?,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): PcToolExecutionResult {
        val prompt = args["prompt"].asStringOrNull()?.trim().orEmpty()
        if (prompt.isEmpty()) {
            return PcToolExecutionResult(false, """{"ok":false,"code":"PROMPT_REQUIRED","message":"prompt is required for dispatch_session."}""", 400)
        }
        val existingHubId = (args["hubSessionId"] ?: args["hub_session_id"]).asStringOrNull()?.trim().orEmpty()
        val requestedWs = (args["workspacePath"] ?: args["workspace_path"]).asStringOrNull()?.trim().orEmpty()
        val requestedAgent = (args["agent"] ?: args["agentType"] ?: args["agent_type"])
            .asStringOrNull()?.trim().orEmpty()

        val (resolved, err) = resolveOnlineRunnerTarget(runnerId, existingHubId, isCancelled, onAbortableConnection)
        if (resolved == null) return err ?: PcToolExecutionResult(false, """{"ok":false,"code":"RUNNER_OFFLINE"}""", 404)
        val targetRunner = resolved.targetRunner
        val hello = resolved.hello
        val hostGen = resolved.hostGen

        val cmdId = "mob-${System.currentTimeMillis()}-${UUID.randomUUID().toString().take(6)}"
        val hubId = existingHubId.ifEmpty { "osmat-$cmdId" }
        var resolvedWsId: String? = null
        val cmdBody = if (existingHubId.isNotEmpty()) {
            buildJsonObject {
                put("client_cmd_id", cmdId)
                put("hub_session_id", existingHubId)
                put("host_generation", hostGen)
                put(
                    "command",
                    buildJsonObject {
                        put("action", "send_prompt")
                        put("text", prompt)
                        put("acquire_control", true)
                    },
                )
            }.toString()
        } else {
            val normalizedAgent = requestedAgent.lowercase()
            val launchableAgents = AndroidCrossDeviceWorkspaceResolver.extractAvailableAgents(targetRunner, hello)
                .orEmpty().mapNotNull { elem ->
                    val agent = elem.asJsonObjectOrNull() ?: return@mapNotNull null
                    if (agent["available"].asBooleanOrNull() == false || agent["launchable"].asBooleanOrNull() == false) {
                        return@mapNotNull null
                    }
                    agent["id"].asStringOrNull()?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
                }
            val agentType = when (normalizedAgent) {
                "claude", "claude-code", "claude_code" -> "claude_code"
                "antigravity", "agy" -> "antigravity"
                "", "auto" -> when {
                    "osmat" in launchableAgents -> "osmat"
                    launchableAgents.isNotEmpty() -> launchableAgents.first()
                    else -> "codex"
                }
                else -> normalizedAgent
            }
            val rawWorkspaces = AndroidCrossDeviceWorkspaceResolver.extractWorkspacesArray(targetRunner, hello)
                .orEmpty()
                .mapNotNull { it.asStringOrNull()?.trim()?.takeIf(String::isNotEmpty) }
            val wsIds = rawWorkspaces.filter { it.startsWith("ws-") }
            if (wsIds.isEmpty()) {
                return PcToolExecutionResult(false, """{"ok":false,"code":"NO_AUTHORIZED_WORKSPACE","message":"Runner '$runnerId' has no authorized ws-* workspace in hello.workspaces."}""", 502)
            }
            val labels = AndroidCrossDeviceWorkspaceResolver.extractWorkspaceLabels(targetRunner, hello)
            val wsId = AndroidCrossDeviceWorkspaceResolver.resolveWorkspaceId(wsIds, labels, requestedWs)
                ?: return PcToolExecutionResult(false, """{"ok":false,"code":"INVALID_WORKSPACE","message":"Requested workspace '$requestedWs' is not an authorized ws-* workspace on runner '$runnerId'."}""", 400)
            resolvedWsId = wsId

            buildJsonObject {
                put("client_cmd_id", cmdId)
                put("hub_session_id", hubId)
                put("host_generation", hostGen)
                put(
                    "command",
                    buildJsonObject {
                        put("action", "connect")
                        put("mode", "create")
                        put("workspace_path", wsId)
                        put("agent_type", agentType)
                        put("initial_prompt", buildJsonObject { put("text", prompt) })
                    },
                )
            }.toString()
        }

        return submitRunnerCommand(
            runnerId = runnerId,
            encodedRunnerId = encodedRunnerId,
            hubId = hubId,
            cmdId = cmdId,
            cursor = resolved.cursor,
            cmdBody = cmdBody,
            isCancelled = isCancelled,
            onAbortableConnection = onAbortableConnection,
            workspaceId = resolvedWsId,
        )
    }

    fun resolveRemoteControlSession(
        runnerId: String,
        deviceName: String,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): JsonObject = resolveRemoteControlSessionOutcome(runnerId, deviceName, isCancelled, onAbortableConnection).payload

    fun resolveRemoteControlSessionOutcome(
        runnerId: String,
        deviceName: String,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): RemoteControlSessionOutcome {
        val cleanId = runnerId.trim()
        val displayName = deviceName.ifBlank { cleanId }

        var deviceCode = ""
        var tailnetCoord = ""
        var tailnetRelay = ""
        var publicCoord = ""
        var publicRelay = ""
        var hostRunning: Boolean? = null
        fun JsonObject.runningFlag(key: String): Boolean? =
            (this[key] as? JsonPrimitive)?.takeUnless { it.isString }.asBooleanOrNull()
        var source = "manual"
        var errorStatus: Int? = null
        var errorCode: String? = null
        var errorMessage: String? = null
        var errorRetryAfter: String? = null

        fun ingestUrl(raw: String?, isRelay: Boolean, expectedTailnet: Boolean? = null) {
            val sanitized = CrossDeviceUrlSanitizer.sanitizeUrl(raw, isRelay) ?: return
            if (expectedTailnet != null && sanitized.isTailnetOrPrivate != expectedTailnet) return
            if (sanitized.isTailnetOrPrivate) {
                if (isRelay && tailnetRelay.isEmpty()) tailnetRelay = sanitized.url
                if (!isRelay && tailnetCoord.isEmpty()) tailnetCoord = sanitized.url
            } else {
                if (isRelay && publicRelay.isEmpty()) publicRelay = sanitized.url
                if (!isRelay && publicCoord.isEmpty()) publicCoord = sanitized.url
            }
        }

        fun captureUpstreamError(res: AgentHubGatewayClient.GatewayCallResult, defaultMessage: String) {
            val err = AndroidCrossDeviceResponseSupport.extractGatewayError(json = json, res = res, defaultMessage = defaultMessage)
            errorStatus = err.status
            errorCode = err.code
            errorMessage = err.message.take(2_000)
            errorRetryAfter = res.retryAfter
        }

        if (getConfig().reuseRunnerForRemoteControl && cleanId.isNotEmpty()) {
            val encoded = MobileNodeRelayWorker.encodeSegment(cleanId)
            val rcRes = agentHubClient.proxyJson(
                "POST", "/v3/remote/runners/$encoded/remote-control/session", "{}",
                isCancelled = isCancelled,
                onAbortableConnection = onAbortableConnection,
            )
            if (rcRes.ok) {
                source = "osmat-runner"
                runCatching {
                    val obj = json.parseToJsonElement(rcRes.bodyJson).asJsonObjectOrNull() ?: return@runCatching
                    deviceCode = (obj["device_code"].asStringOrNull()
                        ?: obj["deviceCode"].asStringOrNull().orEmpty()).filter { it.isDigit() }.take(9)
                    ingestUrl(obj["tailnet_coord_url"].asStringOrNull(), isRelay = false, expectedTailnet = true)
                    ingestUrl(obj["tailnet_relay_url"].asStringOrNull(), isRelay = true, expectedTailnet = true)
                    ingestUrl(obj["public_coord_url"].asStringOrNull(), isRelay = false, expectedTailnet = false)
                    ingestUrl(obj["public_relay_url"].asStringOrNull(), isRelay = true, expectedTailnet = false)
                    ingestUrl(obj["coord_url"].asStringOrNull() ?: obj["coordUrl"].asStringOrNull(), isRelay = false)
                    ingestUrl(obj["relay_url"].asStringOrNull() ?: obj["relayUrl"].asStringOrNull(), isRelay = true)
                    hostRunning = obj.runningFlag("host_running")
                }
            } else if (rcRes.status in REMOTE_CONTROL_FALLBACK_STATUSES) {
                val sysRes = agentHubClient.proxyJson(
                    "GET", "/v3/remote/runners/$encoded/system", null,
                    isCancelled = isCancelled,
                    onAbortableConnection = onAbortableConnection,
                )
                if (sysRes.ok) {
                    runCatching {
                        val root = json.parseToJsonElement(sysRes.bodyJson).asJsonObjectOrNull() ?: return@runCatching
                        val snap = root["system"].asJsonObjectOrNull()
                            ?: root["snapshot"].asJsonObjectOrNull()
                            ?: root
                        val openuu = snap["remoteDesktop"].asJsonObjectOrNull()?.get("openuu").asJsonObjectOrNull()
                        if (openuu != null) {
                            source = "osmat-runner"
                            hostRunning = openuu.runningFlag("running")
                            deviceCode = openuu["deviceCode"].asStringOrNull().orEmpty().filter { it.isDigit() }.take(9)
                            ingestUrl(openuu["coordUrl"].asStringOrNull(), isRelay = false)
                            ingestUrl(openuu["relayUrl"].asStringOrNull(), isRelay = true)
                        }
                    }
                } else {
                    captureUpstreamError(sysRes, "Remote control fallback system request failed (HTTP ${sysRes.status}).")
                }
            } else {
                captureUpstreamError(rcRes, "Remote control session request failed (HTTP ${rcRes.status}).")
            }
        }

        val ok = deviceCode.isNotEmpty() || tailnetCoord.isNotEmpty() || publicCoord.isNotEmpty()
        val payload = buildJsonObject {
            put("ok", ok)
            put("source", source)
            put("runnerId", cleanId)
            put("deviceName", displayName)
            put("deviceCode", deviceCode)
            put("tailnetCoordUrl", tailnetCoord)
            put("tailnetRelayUrl", tailnetRelay)
            put("publicCoordUrl", publicCoord)
            put("publicRelayUrl", publicRelay)
            put("hostRunning", hostRunning)
            put("requiresPin", true)
            if (errorStatus != null) {
                put("status", errorStatus)
                put("code", errorCode.orEmpty())
                put("message", errorMessage.orEmpty())
            }
        }
        return RemoteControlSessionOutcome(
            status = errorStatus?.takeIf { it in 400..599 } ?: 200,
            payload = payload,
            retryAfter = errorRetryAfter,
        )
    }

    fun buildPeersResponseJson(): AgentHubGatewayClient.GatewayCallResult {
        val warnings = mutableListOf<String>()
        val sessRes = agentHubClient.proxyJson("GET", "/v3/remote/sessions", null)
        AndroidCrossDeviceWorkspaceResolver.buildPropagatedPeerError(sessRes) { res, msg ->
            AndroidCrossDeviceResponseSupport.normalizeGatewayError(json = json, res = res, defaultMessage = msg)
        }?.let { return it }
        if (!sessRes.ok) warnings += AndroidCrossDeviceResponseSupport.extractGatewayWarning(json, sessRes)
        val pcs = runCatching {
            if (!sessRes.ok) return@runCatching buildJsonArray {}
            val root = json.parseToJsonElement(sessRes.bodyJson).asJsonObjectOrNull() ?: return@runCatching buildJsonArray {}
            buildJsonArray {
                root["runners"].asJsonArrayOrNull()?.forEach { elem ->
                    val r = elem.asJsonObjectOrNull() ?: return@forEach
                    val id = r["runner_id"].asStringOrNull() ?: r["id"].asStringOrNull() ?: return@forEach
                    val hello = r["hello"].asJsonObjectOrNull()
                    val name = hello?.get("device_name").asStringOrNull()?.takeIf { it.isNotBlank() }
                        ?: hello?.get("deviceName").asStringOrNull()?.takeIf { it.isNotBlank() }
                        ?: r["device_name"].asStringOrNull()?.takeIf { it.isNotBlank() }
                        ?: r["deviceName"].asStringOrNull()?.takeIf { it.isNotBlank() }
                        ?: id
                    val workspaces = hello?.get("workspaces").asJsonArrayOrNull()
                        ?: r["workspaces"].asJsonArrayOrNull()
                    add(buildJsonObject {
                        put("id", id)
                        put("kind", "pc")
                        put("name", name)
                        put("online", r["online"].asBooleanOrNull() == true)
                        put("transport", "platform-runner")
                        if (workspaces != null) put("workspaces", workspaces)
                    })
                }
            }
        }.getOrDefault(buildJsonArray {})

        val mobileRes = agentHubClient.proxyJson("GET", "/v3/remote/mobile-nodes", null)
        AndroidCrossDeviceWorkspaceResolver.buildPropagatedPeerError(mobileRes) { res, msg ->
            AndroidCrossDeviceResponseSupport.normalizeGatewayError(json = json, res = res, defaultMessage = msg)
        }?.let { return it }
        if (!mobileRes.ok) warnings += AndroidCrossDeviceResponseSupport.extractGatewayWarning(json, mobileRes)
        val phones = runCatching {
            if (!mobileRes.ok) return@runCatching buildJsonArray {}
            val root = json.parseToJsonElement(mobileRes.bodyJson).asJsonObjectOrNull() ?: return@runCatching buildJsonArray {}
            val nodes = root["nodes"].asJsonArrayOrNull() ?: root["phones"].asJsonArrayOrNull()
            buildJsonArray {
                nodes?.forEach { elem ->
                    val n = elem.asJsonObjectOrNull() ?: return@forEach
                    val id = n["node_id"].asStringOrNull() ?: n["id"].asStringOrNull() ?: return@forEach
                    val name = n["device_name"].asStringOrNull()?.takeIf { it.isNotBlank() }
                        ?: n["name"].asStringOrNull()?.takeIf { it.isNotBlank() }
                        ?: id
                    add(buildJsonObject {
                        put("id", id)
                        put("kind", "phone")
                        put("name", name)
                        put("online", n["online"].asBooleanOrNull() == true)
                        put("transport", "platform-mobile-node")
                        n["capabilities"].asJsonArrayOrNull()?.let { put("capabilities", it) }
                    })
                }
            }
        }.getOrDefault(buildJsonArray {})

        val warning = warnings.distinct().joinToString("; ").takeIf { it.isNotEmpty() }
        val body = buildJsonObject {
            put("ok", true)
            put("pcs", pcs)
            put("phones", phones)
            if (warning != null) put("warning", warning)
        }.toString()
        return AgentHubGatewayClient.GatewayCallResult(ok = true, status = 200, bodyJson = body)
    }

    private fun buildToolSpec(
        name: String,
        desc: String,
        props: Map<String, Pair<String, String>>,
        required: List<String>,
    ): PhoneDirectWireClient.AgentToolSpec = PhoneDirectWireClient.AgentToolSpec(
        name = name,
        description = desc,
        inputSchema = buildJsonObject {
            put("type", "object")
            put("properties", buildJsonObject {
                for ((k, v) in props) {
                    put(k, buildJsonObject {
                        put("type", v.first)
                        put("description", v.second)
                    })
                }
            })
            if (required.isNotEmpty()) {
                put("required", buildJsonArray { required.forEach { add(JsonPrimitive(it)) } })
            }
        },
    )

    internal companion object {
        private val REMOTE_CONTROL_FALLBACK_STATUSES = setOf(404, 405, 501)

        internal fun isIndeterminateStatus(status: Int): Boolean =
            status < 100 || status >= 500 || status == 408 || status == 429 || status == 499
    }
}
