package dev.tanner.osmat.agenthub

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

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
}
