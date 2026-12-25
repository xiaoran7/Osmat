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

    private fun compactField(raw: String?, maxLen: Int): String? {
        val clean = raw?.replace('\r', ' ')?.replace('\n', ' ')?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        return if (clean.length <= maxLen) clean else "${clean.take((maxLen - 1).coerceAtLeast(1))}…"
    }

    fun formatPluginApprovalDetail(toolName: String, args: JsonObject): String? {
        val parts = when (toolName) {
            "dovet_deliver" -> listOfNotNull(
                compactField(args["room"].strOrNull(), 18)?.let { "room=$it" },
                compactField(args["path"].strOrNull(), 32)?.let { "path=$it" },
                compactField(args["text"].strOrNull(), 32)?.let { "text=$it" },
                if (args["allowSidecar"].boolOrNull() == true) "allowSidecar=true" else null,
            )
            "dovet_pull", "dovet_pull_file" -> listOfNotNull(
                compactField(args["room"].strOrNull(), 20)?.let { "room=$it" },
                compactField(args["messageId"].intOrNull()?.toString() ?: args["messageId"].strOrNull(), 16)
                    ?.let { "messageId=$it" },
                compactField(args["targetPath"].strOrNull() ?: args["destPath"].strOrNull(), 48)
                    ?.let { "path=$it" },
            )
            "magpie_mcp" -> listOfNotNull(
                compactField(args["server"].strOrNull(), 40)?.let { "server=$it" },
                compactField(args["tool"].strOrNull(), 48)?.let { "tool=$it" }
                    ?: compactField(args["action"].strOrNull(), 48)?.let { "action=$it" },
            )
            else -> emptyList()
        }
        return parts.takeIf { it.isNotEmpty() }?.joinToString(", ")?.take(120)
    }
}
