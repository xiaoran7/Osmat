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
    ): Pair<Boolean, String>? {
        if (name != "pc_list_devices" && name != "pc_control") return null
        if (!getConfig().enablePcControlTools) {
            return false to """{"ok":false,"code":"CROSS_DEVICE_TOOL_DISABLED","message":"PC control tools are disabled in Settings."}"""
        }
        if (name == "pc_list_devices") {
            val res = agentHubClient.proxyJson(
                "GET", "/v3/remote/sessions", null,
                isCancelled = isCancelled,
                onAbortableConnection = onAbortableConnection,
            )
            if (!res.ok) return false to res.bodyJson.take(12_000)
            val runners = json.parseObjectOrNull(res.bodyJson)?.get("runners").asJsonArrayOrNull()
                ?: return false to """{"ok":false,"code":"INVALID_SESSIONS_SNAPSHOT"}"""
            return true to buildJsonArray {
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
        }
        val runnerId = (args["runnerId"] ?: args["runner_id"]).asStringOrNull()?.trim().orEmpty()
        val action = args["action"].asStringOrNull()?.trim().orEmpty().ifEmpty { "system_status" }
        if (runnerId.isEmpty()) {
            return false to """{"ok":false,"code":"MISSING_RUNNER_ID","message":"runnerId is required. Call pc_list_devices first."}"""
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
                    return false to """{"ok":false,"code":"INVALID_SESSION_CURSOR","message":"Provide hubSessionId and a non-negative cursor."}"""
                }
                val commandId = args["commandId"].asStringOrNull()?.trim().orEmpty()
                val path = "/v3/remote/sessions/$encoded/${MobileNodeRelayWorker.encodeSegment(hub)}/replies?after=$after"
                val query = if (commandId.isEmpty()) "" else "&commandId=${MobileNodeRelayWorker.encodeSegment(commandId)}"
                val page = agentHubClient.proxyJson(
                    "GET", path + query, null,
                    isCancelled = isCancelled,
                    onAbortableConnection = onAbortableConnection,
                )
                if (!page.ok) return false to normalizeReadSessionError(page)
                val receipt = json.parseObjectOrNull(page.bodyJson)
                    ?: return false to """{"ok":false,"code":"GATEWAY_INVALID_CURSOR","message":"Gateway returned malformed read_session payload."}"""
                val cursorPrim = receipt["cursor"] as? JsonPrimitive
                val returnedCursor = if (cursorPrim != null && !cursorPrim.isString) cursorPrim.content.toLongOrNull() else null
                if (returnedCursor == null || returnedCursor !in 0L..9_007_199_254_740_991L) {
                    return false to """{"ok":false,"code":"GATEWAY_INVALID_CURSOR","message":"Gateway returned an invalid session cursor."}"""
                }
                val resetPrim = receipt["reset"] as? JsonPrimitive
                val isReset = resetPrim != null && !resetPrim.isString && resetPrim.content == "true"
                if (returnedCursor < after && !isReset) {
                    return false to """{"ok":false,"code":"CURSOR_REGRESSION","message":"Gateway returned regressive session cursor $returnedCursor < $after."}"""
                }
                if (commandId.isNotEmpty()) {
                    if (receipt["commandId"].asStringOrNull() != commandId || receipt["status"].asStringOrNull().isNullOrBlank()) {
                        return false to """{"ok":false,"code":"COMMAND_STATUS_UNAVAILABLE"}"""
                    }
                }
                val enriched = buildJsonObject {
                    for ((key, value) in receipt) put(key, value)
                    put("runnerId", runnerId)
                    put("hubSessionId", hub)
                }
                true to enriched.toString()
            }
            "system_status" -> executeSystemStatus(runnerId, encoded, isCancelled, onAbortableConnection)
            "remote_control_info" -> {
                val plan = resolveRemoteControlSession(runnerId, runnerId, isCancelled, onAbortableConnection)
                (plan["ok"].asBooleanOrNull() == true) to plan.toString()
            }
            "dispatch_session" -> executeDispatchSession(runnerId, encoded, args, isCancelled, onAbortableConnection)
            "cancel_session", "interrupt" -> executeCancelSession(runnerId, encoded, args, isCancelled, onAbortableConnection)
            else -> false to """{"ok":false,"code":"UNSUPPORTED_ACTION","message":"Unsupported pc_control action: $action"}"""
        }
    }

    private fun normalizeReadSessionError(page: AgentHubGatewayClient.GatewayCallResult): String {
        val parsed = json.parseObjectOrNull(page.bodyJson)
        val upstreamCode = parsed?.get("code").asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            ?: parsed?.get("error").asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            ?: "HTTP_${page.status}"
        val upstreamError = parsed?.get("error").asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            ?: upstreamCode
        val rawMessage = parsed?.get("message").asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            ?: "Cannot read the delegated session."

        fun buildPayload(message: String): String = buildJsonObject {
            put("ok", false)
            put("status", page.status)
            put("code", upstreamCode)
            put("error", upstreamError)
            put("message", message)
        }.toString()

        val initial = buildPayload(rawMessage)
        if (initial.length <= MAX_ERROR_PAYLOAD_CHARS) return initial
        val budget = (MAX_ERROR_PAYLOAD_CHARS - buildPayload("").length).coerceAtLeast(0)
        var trimmed = rawMessage.take(budget)
        var candidate = buildPayload(trimmed)
        while (candidate.length > MAX_ERROR_PAYLOAD_CHARS && trimmed.isNotEmpty()) {
            val excess = candidate.length - MAX_ERROR_PAYLOAD_CHARS
            trimmed = trimmed.dropLast(maxOf(1, excess))
            candidate = buildPayload(trimmed)
        }
        return if (candidate.length <= MAX_ERROR_PAYLOAD_CHARS) {
            candidate
        } else {
            buildJsonObject {
                put("ok", false)
                put("status", page.status)
                put("code", upstreamCode.take(256))
                put("error", upstreamError.take(256))
                put("message", rawMessage.take(1_000))
            }.toString().take(MAX_ERROR_PAYLOAD_CHARS)
        }
    }

    private fun executeSystemStatus(
        runnerId: String,
        encodedRunnerId: String,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): Pair<Boolean, String> {
        val res = agentHubClient.proxyJson(
            "GET", "/v3/remote/runners/$encodedRunnerId/system", null,
            isCancelled = isCancelled,
            onAbortableConnection = onAbortableConnection,
        )
        if (res.status == 501) {
            val parsed = json.parseObjectOrNull(res.bodyJson)
            val message = parsed?.get("message").asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                ?: "Target runner or gateway does not support /v3/remote/runners/:id/system telemetry."
            return false to buildJsonObject {
                put("ok", false)
                put("code", "UNSUPPORTED_GATEWAY_FEATURE")
                put("message", message)
            }.toString()
        }
        if (res.status == 404) {
            val parsed = json.parseObjectOrNull(res.bodyJson)
            val code = parsed?.get("code").asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                ?: parsed?.get("error").asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() && it != "HTTP_404" }
                ?: "RUNNER_NOT_FOUND"
            val message = parsed?.get("message").asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                ?: "Target runner \"$runnerId\" was not found."
            return false to buildJsonObject {
                put("ok", false)
                put("code", code)
                put("message", message)
            }.toString()
        }
        if (!res.ok) {
            return false to res.bodyJson.take(12_000)
        }
        val unwrapped = runCatching {
            val root = json.parseToJsonElement(res.bodyJson).asJsonObjectOrNull() ?: return@runCatching null
            root["system"].asJsonObjectOrNull()
                ?: root["snapshot"].asJsonObjectOrNull()
                ?: root
        }.getOrNull()
        return true to (unwrapped?.toString() ?: res.bodyJson).take(12_000)
    }

    private data class ResolvedRunnerTarget(
        val targetRunner: JsonObject,
        val hello: JsonObject?,
        val hostGen: String,
        val cursor: Long,
    )

    private fun resolveOnlineRunnerTarget(
        runnerId: String,
        existingHubId: String,
        isCancelled: (() -> Boolean)?,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): Pair<ResolvedRunnerTarget?, String?> {
        val snapRes = agentHubClient.proxyJson(
            "GET", "/v3/remote/sessions", null,
            isCancelled = isCancelled,
            onAbortableConnection = onAbortableConnection,
        )
        if (!snapRes.ok) return null to snapRes.bodyJson.take(12_000)
        val snapRoot = runCatching { json.parseToJsonElement(snapRes.bodyJson).asJsonObjectOrNull() }.getOrNull()
            ?: return null to """{"ok":false,"code":"INVALID_SESSIONS_SNAPSHOT","message":"Malformed /v3/remote/sessions response."}"""

        val targetRunner = snapRoot["runners"].asJsonArrayOrNull().orEmpty().firstNotNullOfOrNull { elem ->
            val ro = elem.asJsonObjectOrNull() ?: return@firstNotNullOfOrNull null
            val rid = ro["runner_id"].asStringOrNull() ?: ro["id"].asStringOrNull()
            if (rid == runnerId) ro else null
        }
        if (targetRunner == null || targetRunner["online"].asBooleanOrNull() != true) {
            return null to """{"ok":false,"code":"RUNNER_OFFLINE","message":"Target PC '$runnerId' is offline or unreachable."}"""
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
            ?: return null to """{"ok":false,"code":"MISSING_HOST_GENERATION","message":"Runner '$runnerId' did not advertise host_generation in hello."}"""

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
    ): Pair<Boolean, String> {
        val res = agentHubClient.proxyJson(
            "POST", "/v3/remote/runners/$encodedRunnerId/commands", cmdBody,
            isCancelled = isCancelled,
            onAbortableConnection = onAbortableConnection,
        )
        if (!res.ok && res.status == 499) {
            val abortBody = json.parseObjectOrNull(res.bodyJson)
            if (abortBody != null && abortBody["pre_send_abort"].asBooleanOrNull() == true) {
                return false to buildJsonObject {
                    put("ok", false)
                    put("code", abortBody["code"].asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() } ?: "CLIENT_ABORTED")
                    put("message", abortBody["message"].asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() } ?: "Request cancelled by caller.")
                }.toString()
            }
        }
        if (!res.ok && !isIndeterminateStatus(res.status)) return false to res.bodyJson.take(12_000)
        val ack = if (res.ok) json.parseObjectOrNull(res.bodyJson) else null
        val reportedStatus = ack?.get("status").asStringOrNull()?.trim().orEmpty()
        val returnedCmdId = ack?.get("client_cmd_id").asStringOrNull()?.trim().orEmpty()
        val validQueued = res.ok && reportedStatus == "queued" && returnedCmdId == cmdId
        val validAccepted = res.ok && reportedStatus == "accepted" && (returnedCmdId.isEmpty() || returnedCmdId == cmdId)
        val acceptedOrQueued = validQueued || validAccepted
        return acceptedOrQueued to buildJsonObject {
            put("ok", acceptedOrQueued)
            put("status", if (acceptedOrQueued) reportedStatus else "indeterminate")
            if (!acceptedOrQueued) {
                put("code", "COMMAND_OUTCOME_UNKNOWN")
                put("message", "Use read_session with this commandId before retrying.")
            }
            put("runnerId", runnerId)
            put("hubSessionId", hubId)
            put("commandId", cmdId)
            put("cursor", cursor)
        }.toString()
    }

    private fun executeCancelSession(
        runnerId: String,
        encodedRunnerId: String,
        args: JsonObject,
        isCancelled: (() -> Boolean)?,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): Pair<Boolean, String> {
        val hubId = (args["hubSessionId"] ?: args["hub_session_id"]).asStringOrNull()?.trim().orEmpty()
        if (hubId.isEmpty()) {
            return false to """{"ok":false,"code":"HUB_SESSION_ID_REQUIRED","message":"hubSessionId is required for cancel_session."}"""
        }
        val (resolved, err) = resolveOnlineRunnerTarget(runnerId, hubId, isCancelled, onAbortableConnection)
        if (resolved == null) return false to (err ?: """{"ok":false,"code":"RUNNER_OFFLINE"}""")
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
    ): Pair<Boolean, String> {
        val prompt = args["prompt"].asStringOrNull()?.trim().orEmpty()
        if (prompt.isEmpty()) {
            return false to """{"ok":false,"code":"PROMPT_REQUIRED","message":"prompt is required for dispatch_session."}"""
        }
        val existingHubId = (args["hubSessionId"] ?: args["hub_session_id"]).asStringOrNull()?.trim().orEmpty()
        val requestedWs = (args["workspacePath"] ?: args["workspace_path"]).asStringOrNull()?.trim().orEmpty()
        val requestedAgent = (args["agent"] ?: args["agentType"] ?: args["agent_type"])
            .asStringOrNull()?.trim().orEmpty()

        val (resolved, err) = resolveOnlineRunnerTarget(runnerId, existingHubId, isCancelled, onAbortableConnection)
        if (resolved == null) return false to (err ?: """{"ok":false,"code":"RUNNER_OFFLINE"}""")
        val targetRunner = resolved.targetRunner
        val hello = resolved.hello
        val hostGen = resolved.hostGen

        val cmdId = "mob-${System.currentTimeMillis()}-${UUID.randomUUID().toString().take(6)}"
        val hubId = existingHubId.ifEmpty { "osmat-$cmdId" }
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
                return false to """{"ok":false,"code":"NO_AUTHORIZED_WORKSPACE","message":"Runner '$runnerId' has no authorized ws-* workspace in hello.workspaces."}"""
            }
            val labels = AndroidCrossDeviceWorkspaceResolver.extractWorkspaceLabels(targetRunner, hello)
            val resolvedWsId = AndroidCrossDeviceWorkspaceResolver.resolveWorkspaceId(wsIds, labels, requestedWs)
                ?: return false to """{"ok":false,"code":"INVALID_WORKSPACE","message":"Requested workspace '$requestedWs' is not an authorized ws-* workspace on runner '$runnerId'."}"""

            buildJsonObject {
                put("client_cmd_id", cmdId)
                put("hub_session_id", hubId)
                put("host_generation", hostGen)
                put(
                    "command",
                    buildJsonObject {
                        put("action", "connect")
                        put("mode", "create")
                        put("workspace_path", resolvedWsId)
                        put("agent_type", agentType)
                        put("initial_prompt", buildJsonObject { put("text", prompt) })
                    },
                )
            }.toString()
        }

        return submitRunnerCommand(runnerId, encodedRunnerId, hubId, cmdId, resolved.cursor, cmdBody, isCancelled, onAbortableConnection)
    }

    fun resolveRemoteControlSession(
        runnerId: String,
        deviceName: String,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): JsonObject {
        val cleanId = runnerId.trim()
        val displayName = deviceName.ifBlank { cleanId }
        if (!getConfig().reuseRunnerForRemoteControl) {
            return buildJsonObject {
                put("ok", false)
                put("source", "manual")
                put("runnerId", cleanId)
                put("deviceName", displayName)
                put("deviceCode", "")
                put("tailnetCoordUrl", "")
                put("tailnetRelayUrl", "")
                put("publicCoordUrl", "")
                put("publicRelayUrl", "")
                put("hostRunning", false)
                put("requiresPin", true)
            }
        }

        var deviceCode = ""
        var tailnetCoord = ""
        var tailnetRelay = ""
        var publicCoord = ""
        var publicRelay = ""
        var hostRunning = false
        var source = "manual"
        var errorStatus: Int? = null
        var errorCode: String? = null
        var errorMessage: String? = null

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

        if (cleanId.isNotEmpty()) {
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
                    hostRunning = obj["host_running"].asBooleanOrNull() != false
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
                            hostRunning = openuu["running"].asBooleanOrNull() == true
                            deviceCode = openuu["deviceCode"].asStringOrNull().orEmpty().filter { it.isDigit() }.take(9)
                            ingestUrl(openuu["coordUrl"].asStringOrNull(), isRelay = false)
                            ingestUrl(openuu["relayUrl"].asStringOrNull(), isRelay = true)
                        }
                    }
                }
            } else {
                val errObj = json.parseObjectOrNull(rcRes.bodyJson)
                errorStatus = rcRes.status
                errorCode = errObj?.get("code").asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                    ?: errObj?.get("error").asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                    ?: "HTTP_${rcRes.status}"
                errorMessage = errObj?.get("message").asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                    ?: "Remote control session request failed (HTTP ${rcRes.status})."
            }
        }

        val ok = deviceCode.isNotEmpty() || tailnetCoord.isNotEmpty() || publicCoord.isNotEmpty()
        return buildJsonObject {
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
    }

    fun buildPeersResponseJson(): String {
        val sessRes = agentHubClient.proxyJson("GET", "/v3/remote/sessions", null)
        val pcs = runCatching {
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

        val phones = runCatching {
            val mobileRes = agentHubClient.proxyJson("GET", "/v3/remote/mobile-nodes", null)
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

        return buildJsonObject {
            put("ok", true)
            put("pcs", pcs)
            put("phones", phones)
        }.toString()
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
        private const val MAX_ERROR_PAYLOAD_CHARS = 12_000
        private val REMOTE_CONTROL_FALLBACK_STATUSES = setOf(404, 405, 501)

        internal fun isIndeterminateStatus(status: Int): Boolean =
            status < 100 || status >= 500 || status == 408 || status == 429 || status == 499
    }
}
