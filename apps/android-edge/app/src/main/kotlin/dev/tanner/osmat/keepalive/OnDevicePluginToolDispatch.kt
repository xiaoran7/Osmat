package dev.tanner.osmat.keepalive

import dev.tanner.osmat.dovet.DovetGatewayClient
import kotlinx.serialization.json.JsonObject
import java.io.File

/**
 * Dispatch gate and strict-mode approval detail formatting for Android plugin agent tools
 * (Dovet and Magpie MCP). Keeps [OnDeviceAgentHelpers] well within the 800-line file cap.
 *
 * Author: Tanner
 */
internal object OnDevicePluginToolDispatch {

    private const val DOVET_UNAVAILABLE_JSON =
        """{"ok":false,"code":"DOVET_PLUGIN_DISABLED","error":"Dovet plugin is unavailable."}"""
    private const val DOVET_DISABLED_JSON =
        """{"ok":false,"code":"DOVET_PLUGIN_DISABLED","error":"Dovet plugin is disabled."}"""
    private const val DOVET_AGENT_TOOLS_DISABLED_JSON =
        """{"ok":false,"code":"DOVET_AGENT_TOOLS_DISABLED","error":"Dovet agent tools are disabled in Settings."}"""

    fun executeDovetTool(
        dovetClient: DovetGatewayClient?,
        workspaceRoot: File,
        name: String,
        args: JsonObject,
    ): Pair<Boolean, String> {
        val client = dovetClient ?: return false to DOVET_UNAVAILABLE_JSON
        val cfg = client.getConfig()
        if (!cfg.enabled) return false to DOVET_DISABLED_JSON
        if (!cfg.enableAgentTools) return false to DOVET_AGENT_TOOLS_DISABLED_JSON
        return when (name) {
            "dovet_deliver" -> {
                val res = client.deliver(
                    workspaceRoot = workspaceRoot,
                    relPath = args["path"].strOrNull(),
                    text = args["text"].strOrNull(),
                    summary = args["summary"].strOrNull(),
                    room = args["room"].strOrNull(),
                    senderNameOverride = args["senderName"].strOrNull(),
                    allowSidecar = args["allowSidecar"].boolOrNull() == true,
                )
                res.ok to res.bodyJson.take(12_000)
            }
            "dovet_inbox", "dovet_list_inbox" -> {
                client.listMessages(
                    room = args["room"].strOrNull(),
                    limit = args["limit"].intOrNull() ?: 20,
                    includeRooms = true,
                ).let { it.ok to it.bodyJson.take(16_000) }
            }
            "dovet_pull", "dovet_pull_file" -> {
                val messageId = args["messageId"].intOrNull() ?: args["messageId"].strOrNull()?.toIntOrNull() ?: -1
                val dest = args["targetPath"].strOrNull() ?: args["destPath"].strOrNull()
                client.pullFile(
                    workspaceRoot = workspaceRoot,
                    messageId = messageId,
                    room = args["room"].strOrNull(),
                    destPath = dest,
                ).let { it.ok to it.bodyJson.take(12_000) }
            }
            "dovet_rooms" -> client.listRooms().let { it.ok to it.bodyJson.take(12_000) }
            else -> false to """{"ok":false,"error":"unknown_tool:$name"}"""
        }
    }

    fun formatPluginApprovalDetail(toolName: String, args: JsonObject): String? {
        val parts = when (toolName) {
            "dovet_deliver" -> {
                val room = args["room"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }?.let { "room=$it" }
                val path = args["path"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }?.let { "path=$it" }
                val text = args["text"].strOrNull()?.replace('\r', ' ')?.replace('\n', ' ')?.trim()
                    ?.takeIf { it.isNotEmpty() }?.let { "text=${it.take(40)}" }
                val allowSidecar = if (args["allowSidecar"].boolOrNull() == true) "allowSidecar=true" else null
                listOfNotNull(room, path, text, allowSidecar)
            }
            "dovet_pull", "dovet_pull_file" -> listOfNotNull(
                args["room"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }?.let { "room=$it" },
                (args["messageId"].intOrNull()?.toString() ?: args["messageId"].strOrNull()?.trim())
                    ?.takeIf { it.isNotEmpty() }?.let { "messageId=$it" },
                (args["targetPath"].strOrNull() ?: args["destPath"].strOrNull())?.trim()
                    ?.takeIf { it.isNotEmpty() }?.let { "path=$it" },
            )
            "magpie_mcp" -> listOfNotNull(
                args["server"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }?.let { "server=$it" },
                args["tool"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }?.let { "tool=$it" }
                    ?: args["action"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }?.let { "action=$it" },
            )
            else -> emptyList()
        }
        return parts.takeIf { it.isNotEmpty() }?.joinToString(", ")?.take(120)
    }
}
