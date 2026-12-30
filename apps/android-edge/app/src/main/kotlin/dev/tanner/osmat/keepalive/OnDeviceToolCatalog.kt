package dev.tanner.osmat.keepalive

import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.dovet.DovetGatewayClient
import dev.tanner.osmat.magpie.MagpieCloudGatewayClient
import dev.tanner.osmat.security.PcSessionContextSupport.AgentHubAccountScope
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.Locale

/**
 * Shared runtime tool-catalog builder for Android on-device execution and `GET /v1/tools`.
 * Reuses [OnDeviceAgentHelpers.buildToolSpecs], [AndroidCrossDeviceBridge.buildPcControlToolSpecs],
 * and [OnDeviceContextTools] with live Magpie MCP, Dovet, and PC settings plus session-activated tools.
 *
 * Author: Tanner
 */
internal object OnDeviceToolCatalog {

    const val PLAN_MODE_READONLY_CODE = "PLAN_MODE_READONLY"

    val PLAN_MODE_CATALOG_TOOLS: Set<String> = setOf(
        "tool_search",
        "context_checkpoint",
        "todo_write",
        "list_files",
        "read_file",
        "grep_search",
        "web_fetch",
        "web_search",
        "skill_view",
        "android_notifications_read",
        "phone_assist_read",
        "phone_screen_observe",
        "pc_list_devices",
        "dovet_inbox",
        "dovet_rooms",
    )

    private val PLAN_MODE_PC_READONLY_ACTIONS: Set<String> = setOf(
        "system_status",
        "remote_control_info",
        "read_session",
    )

    fun isPlanMode(permissionPolicy: String?): Boolean =
        permissionPolicy?.trim()?.lowercase(Locale.US) == "plan"

    fun isPlanModeReadonlyToolCall(toolName: String, args: JsonObject): Boolean {
        val normalized = toolName.trim()
        if (normalized in PLAN_MODE_CATALOG_TOOLS || normalized == "dovet_list_inbox") return true
        return when (normalized) {
            "memory_manage" -> {
                val op = args["operation"].strOrNull()?.trim()?.lowercase(Locale.ROOT).orEmpty()
                op.isEmpty() || op == "read"
            }
            "android_media_control" -> {
                val action = args["action"].strOrNull()?.trim()?.lowercase(Locale.ROOT).orEmpty()
                action.isEmpty() || action == "status" || action == "snapshot"
            }
            "pc_control" -> args["action"].strOrNull()?.trim() in PLAN_MODE_PC_READONLY_ACTIONS
            "magpie_mcp" -> args["action"].strOrNull()?.trim() == "list_tools"
            else -> false
        }
    }

    fun buildPlanModeInstructionBlock(permissionPolicy: String?): String? {
        if (!isPlanMode(permissionPolicy)) return null
        return listOf(
            "<plan_mode_readonly>",
            "Plan Mode is active (read-only). Mutating tools, shell execution, and device actuation are disabled.",
            "- Inspect the workspace with read-only tools and track steps with `todo_write` as needed.",
            "- Do NOT attempt to edit, create, or delete files, run shell commands, or spawn writable subagents.",
            "- Present a clear, grounded implementation plan with exact file paths and verification steps so the user can switch out of Plan Mode to execute.",
            "</plan_mode_readonly>",
        ).joinToString("\n")
    }

    fun buildPlanModeBlockedResult(toolName: String): Triple<String, Boolean, String> {
        val msg = "[$PLAN_MODE_READONLY_CODE] Tool \"$toolName\" is blocked in read-only Plan Mode. Switch out of Plan Mode to modify files or execute mutating commands."
        val payload = buildJsonObject {
            put("ok", false)
            put("code", PLAN_MODE_READONLY_CODE)
            put("error", msg)
        }.toString()
        return Triple("blocked", false, payload)
    }

    data class Snapshot(
        val harnessMode: String,
        val registeredTools: List<PhoneDirectWireClient.AgentToolSpec>,
        val activeToolNames: List<String>,
        val deferredToolNames: List<String>,
    ) {
        fun toJsonString(): String = buildJsonObject {
            put("ok", true)
            put("harnessMode", harnessMode)
            put(
                "registeredTools",
                buildJsonArray {
                    for (tool in registeredTools) {
                        add(
                            buildJsonObject {
                                put("name", tool.name)
                                put("description", tool.description)
                            },
                        )
                    }
                },
            )
            put("activeToolNames", buildJsonArray { activeToolNames.forEach { add(JsonPrimitive(it)) } })
            put("deferredToolNames", buildJsonArray { deferredToolNames.forEach { add(JsonPrimitive(it)) } })
        }.toString()
    }

    fun resolveHarnessMode(raw: String?, fallback: String? = null): String {
        val candidate = raw?.trim()?.takeIf { it.isNotEmpty() } ?: fallback?.trim()
        return when (candidate?.lowercase(Locale.US)) {
            "omo-guarded" -> "omo-guarded"
            "omo-dag" -> "omo-dag"
            else -> "pi-sovereign"
        }
    }

    fun resolvePermissionPolicy(requested: String?, resolvedMode: String): String {
        val explicit = requested?.trim()?.lowercase(Locale.US)?.takeIf { it.isNotEmpty() }
        if (explicit != null) return explicit
        return if (resolvedMode == "omo-guarded") "strict" else "auto"
    }

    fun resolveEffort(requested: String?, sessionEffort: String?): String? = when {
        requested == null -> sessionEffort?.trim()?.takeIf { it.isNotEmpty() }
        requested.isBlank() -> null
        else -> requested.trim()
    }

    fun buildRegisteredToolSpecs(
        configStore: SecureConfigStore,
        magpieClient: MagpieCloudGatewayClient?,
        dovetClient: DovetGatewayClient?,
        crossDeviceBridge: AndroidCrossDeviceBridge?,
        enabledMagpieMcpServersOverride: List<String>? = null,
        permissionPolicy: String? = null,
    ): List<PhoneDirectWireClient.AgentToolSpec> {
        val enabledMcpServers = enabledMagpieMcpServersOverride ?: run {
            if (magpieClient == null) {
                emptyList()
            } else {
                val mpCfg = configStore.getMagpiePluginConfig()
                val eff = magpieClient.resolveEffectiveConnection()
                if (mpCfg.enabled && eff.originBound && eff.baseUrl.isNotBlank()) {
                    mpCfg.enabledMcpServers
                } else {
                    emptyList()
                }
            }
        }
        val dovetEnabled = dovetClient?.getConfig()?.let { it.enabled && it.enableAgentTools } == true
        val pcSpecs = crossDeviceBridge?.buildPcControlToolSpecs() ?: emptyList()
        val specs = OnDeviceAgentHelpers.buildToolSpecs(enabledMcpServers, dovetEnabled) + pcSpecs
        return if (isPlanMode(permissionPolicy)) {
            specs.filter { it.name in PLAN_MODE_CATALOG_TOOLS }
        } else {
            specs
        }
    }

    fun buildContextTools(
        registeredTools: List<PhoneDirectWireClient.AgentToolSpec>,
        harnessMode: String?,
        keepRecentTurns: Int = 6,
        sessionMessages: List<SecureConfigStore.StoredSessionMessage> = emptyList(),
        activeAccount: AgentHubAccountScope? = null,
        permissionPolicy: String? = null,
    ): OnDeviceContextTools {
        val resolvedMode = resolveHarnessMode(harnessMode)
        val contextTools = OnDeviceContextTools(
            catalog = registeredTools,
            minimal = resolvedMode == "pi-sovereign",
            keepRecentTurns = keepRecentTurns,
            planMode = isPlanMode(permissionPolicy),
        )
        if (sessionMessages.isNotEmpty()) {
            contextTools.restoreTools(sessionContext(sessionMessages, activeAccount = activeAccount).tools)
        }
        return contextTools
    }

    fun buildSnapshot(
        configStore: SecureConfigStore,
        magpieClient: MagpieCloudGatewayClient?,
        dovetClient: DovetGatewayClient?,
        crossDeviceBridge: AndroidCrossDeviceBridge?,
        sessionId: String? = null,
        harnessMode: String? = null,
        permissionPolicy: String? = null,
    ): Snapshot {
        val cleanSessionId = sessionId?.trim()?.takeIf { it.isNotEmpty() }
        val session = cleanSessionId?.let { configStore.getSession(it) }
        val resolvedMode = resolveHarnessMode(harnessMode, fallback = session?.harnessMode)
        val registeredTools = buildRegisteredToolSpecs(
            configStore = configStore,
            magpieClient = magpieClient,
            dovetClient = dovetClient,
            crossDeviceBridge = crossDeviceBridge,
            permissionPolicy = permissionPolicy,
        )
        val sessionMessages = session?.messages.orEmpty()
        val activeAccount = if (crossDeviceBridge == null) {
            null
        } else {
            AgentHubAccountScope.fromConfig(configStore.getAgentHubConfig())
        }
        val contextTools = buildContextTools(
            registeredTools = registeredTools,
            harnessMode = resolvedMode,
            sessionMessages = sessionMessages,
            activeAccount = activeAccount,
            permissionPolicy = permissionPolicy,
        )
        val activeToolNames = contextTools.active.map { it.name }
        val activeSet = activeToolNames.toSet()
        val deferredToolNames = registeredTools.map { it.name }.filterNot { it in activeSet }
        return Snapshot(
            harnessMode = resolvedMode,
            registeredTools = registeredTools,
            activeToolNames = activeToolNames,
            deferredToolNames = deferredToolNames,
        )
    }
}
