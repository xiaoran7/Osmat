package dev.tanner.osmat.agenthub

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Pure runner metadata extraction, ephemeral workspace filtering, and canonical path
 * normalization for [AndroidCrossDevicePcClient].
 *
 * Parity with Desktop `apps/server/src/cross-device-pc-actions.ts` and
 * `apps/server/src/local-runner-merge.ts`.
 *
 * Author: Tanner
 */
internal object AndroidCrossDeviceWorkspaceResolver {

    val REMOTE_WORKSPACE_ID_RE = Regex("^ws-[A-Za-z0-9_-]{1,24}-[0-9a-f]{16}$")

    private val DRIVE_SPACE_RE = Regex("^([A-Za-z]):\\s+")
    private val DRIVE_SLASHES_RE = Regex("^([A-Za-z]):/+")
    private val MULTI_SLASH_RE = Regex("/{2,}")
    private val DRIVE_ROOT_RE = Regex("^[A-Za-z]:/$")
    private val TRAILING_SLASHES_RE = Regex("/+$")
    private val DRIVE_PREFIX_RE = Regex("^[A-Za-z]:/")

    fun extractRunnerId(runner: JsonObject): String? =
        runner["runner_id"].asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            ?: runner["id"].asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }

    fun extractDeviceNameElement(runner: JsonObject, hello: JsonObject?): JsonElement? {
        val name = hello?.get("device_name").asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            ?: hello?.get("deviceName").asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            ?: runner["device_name"].asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            ?: runner["deviceName"].asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            ?: return null
        return JsonPrimitive(name)
    }

    fun extractWorkspacesArray(runner: JsonObject, hello: JsonObject?): JsonArray? =
        hello?.get("workspaces").asJsonArrayOrNull()
            ?: runner["workspaces"].asJsonArrayOrNull()

    fun extractWorkspaceLabels(runner: JsonObject, hello: JsonObject?): JsonObject? =
        hello?.get("workspace_labels").asJsonObjectOrNull()
            ?: runner["workspace_labels"].asJsonObjectOrNull()

    fun extractAvailableAgents(runner: JsonObject, hello: JsonObject?): JsonArray? =
        hello?.get("available_agents").asJsonArrayOrNull()
            ?: runner["available_agents"].asJsonArrayOrNull()

    fun isEphemeralRemoteWorkspace(wsId: String, label: String? = null): Boolean {
        val idLower = wsId.lowercase()
        if (
            idLower.startsWith("ws-_tmp") ||
            idLower.startsWith("ws-.tmp") ||
            idLower.startsWith("ws-agenthub-native-") ||
            idLower.startsWith("ws-temp-") ||
            idLower.startsWith("ws-probe-workspace-") ||
            idLower.startsWith("ws-outputs-")
        ) {
            return true
        }
        val lbl = label.orEmpty().replace('\\', '/').lowercase()
        return lbl.contains("/appdata/local/temp") ||
            lbl.contains("/.claude/worktrees/") ||
            lbl.contains("/_scratch/") ||
            lbl.contains("/e2e-data/")
    }

    fun normalizePathSlashes(raw: String): String {
        var out = raw.trim().replace('\\', '/')
        out = DRIVE_SPACE_RE.replace(out, "$1:/")
        out = DRIVE_SLASHES_RE.replace(out, "$1:/")
        out = MULTI_SLASH_RE.replace(out, "/")
        if (out.length > 1 && !DRIVE_ROOT_RE.matches(out)) {
            out = TRAILING_SLASHES_RE.replace(out, "")
        }
        return out
    }

    fun canonicalWorkspacePathKey(raw: String): String {
        val norm = normalizePathSlashes(raw)
        if (norm.isEmpty() || norm == ".") return ""
        if (DRIVE_PREFIX_RE.containsMatchIn(norm) || norm.startsWith("~/")) {
            return norm.lowercase()
        }
        return norm
    }

    fun isValidRemoteWorkspaceId(wsId: String): Boolean = REMOTE_WORKSPACE_ID_RE.matches(wsId)

    fun resolveValidWorkspaceId(
        runner: JsonObject,
        hello: JsonObject?,
        requestedWs: String,
    ): String? {
        val validIds = extractWorkspacesArray(runner, hello)
            .orEmpty()
            .mapNotNull { it.asStringOrNull()?.trim()?.takeIf(::isValidRemoteWorkspaceId) }
        val labels = extractWorkspaceLabels(runner, hello)
        return resolveWorkspaceId(validIds, labels, requestedWs)
    }

    fun resolveWorkspaceId(wsIds: List<String>, labels: JsonObject?, requestedWs: String): String? {
        if (wsIds.isEmpty()) return null
        val trimmed = requestedWs.trim()
        if (trimmed.isEmpty() || trimmed == ".") {
            return wsIds.firstOrNull { wsId ->
                !isEphemeralRemoteWorkspace(wsId, labels?.get(wsId).asStringOrNull())
            } ?: wsIds.first()
        }
        if (trimmed in wsIds) return trimmed
        val requestedKey = canonicalWorkspacePathKey(trimmed)
        if (requestedKey.isEmpty()) return null
        return wsIds.firstOrNull { wsId ->
            val label = labels?.get(wsId).asStringOrNull() ?: return@firstOrNull false
            canonicalWorkspacePathKey(label) == requestedKey
        }
    }

    private val PROPAGATED_PEER_ERROR_STATUSES = setOf(401, 403, 429)

    fun buildPropagatedPeerError(
        res: AgentHubGatewayClient.GatewayCallResult,
        formatErrorBody: (AgentHubGatewayClient.GatewayCallResult, String) -> String,
    ): AgentHubGatewayClient.GatewayCallResult? {
        if (res.status !in PROPAGATED_PEER_ERROR_STATUSES) return null
        return AgentHubGatewayClient.GatewayCallResult(
            ok = false,
            status = res.status,
            bodyJson = formatErrorBody(res, "Failed to fetch cross-device peers (HTTP ${res.status})."),
            retryAfter = if (res.status == 429) res.retryAfter else null,
        )
    }

    fun extractPeersPcsArray(
        sessRes: AgentHubGatewayClient.GatewayCallResult,
        json: Json,
    ): JsonArray = runCatching {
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

    fun extractPeersPhonesArray(
        mobileRes: AgentHubGatewayClient.GatewayCallResult,
        json: Json,
    ): JsonArray = runCatching {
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

    private const val ACCOUNT_SWITCHED_BODY =
        """{"ok":false,"code":"ACCOUNT_SWITCHED","error":"ACCOUNT_SWITCHED","message":"Account switched during cross-device request."}"""

    fun accountSwitchedToolError(): AndroidCrossDevicePcClient.PcToolExecutionResult =
        AndroidCrossDevicePcClient.PcToolExecutionResult(
            ok = false,
            bodyJson = ACCOUNT_SWITCHED_BODY,
            httpStatus = 409,
        )

    fun accountSwitchedGatewayError(): AgentHubGatewayClient.GatewayCallResult =
        AgentHubGatewayClient.GatewayCallResult(
            ok = false,
            status = 409,
            bodyJson = ACCOUNT_SWITCHED_BODY,
        )

    fun accountSwitchedRemoteControlOutcome(
        runnerId: String,
        deviceName: String,
    ): AndroidCrossDevicePcClient.RemoteControlSessionOutcome =
        AndroidCrossDevicePcClient.RemoteControlSessionOutcome(
            status = 409,
            payload = buildJsonObject {
                put("ok", false)
                put("source", "manual")
                put("runnerId", runnerId)
                put("deviceName", deviceName)
                put("deviceCode", "")
                put("tailnetCoordUrl", "")
                put("tailnetRelayUrl", "")
                put("publicCoordUrl", "")
                put("publicRelayUrl", "")
                put("hostRunning", JsonNull)
                put("requiresPin", true)
                put("status", 409)
                put("code", "ACCOUNT_SWITCHED")
                put("error", "ACCOUNT_SWITCHED")
                put("message", "Account switched during cross-device request.")
            },
        )
}
