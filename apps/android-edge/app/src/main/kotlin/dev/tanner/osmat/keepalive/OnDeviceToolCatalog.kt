package dev.tanner.osmat.keepalive

import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.dovet.DovetGatewayClient
import dev.tanner.osmat.magpie.MagpieCloudGatewayClient
import dev.tanner.osmat.security.PcSessionContextSupport.AgentHubAccountScope
import dev.tanner.osmat.security.SecureConfigStore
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
    ): List<PhoneDirectWireClient.AgentToolSpec> {
        val enabledMcpServers = enabledMagpieMcpServersOverride ?: run {
            if (magpieClient == null) {
                emptyList()
            } else {
                val mpCfg = configStore.getMagpiePluginConfig()
                if (mpCfg.enabled) mpCfg.enabledMcpServers else emptyList()
            }
        }
        val dovetEnabled = dovetClient?.getConfig()?.let { it.enabled && it.enableAgentTools } == true
        val pcSpecs = crossDeviceBridge?.buildPcControlToolSpecs() ?: emptyList()
        return OnDeviceAgentHelpers.buildToolSpecs(enabledMcpServers, dovetEnabled) + pcSpecs
    }

    fun buildContextTools(
        registeredTools: List<PhoneDirectWireClient.AgentToolSpec>,
        harnessMode: String?,
        keepRecentTurns: Int = 6,
        sessionMessages: List<SecureConfigStore.StoredSessionMessage> = emptyList(),
        activeAccount: AgentHubAccountScope? = null,
    ): OnDeviceContextTools {
        val resolvedMode = resolveHarnessMode(harnessMode)
        val contextTools = OnDeviceContextTools(
            catalog = registeredTools,
            minimal = resolvedMode == "pi-sovereign",
            keepRecentTurns = keepRecentTurns,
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
    ): Snapshot {
        val cleanSessionId = sessionId?.trim()?.takeIf { it.isNotEmpty() }
        val session = cleanSessionId?.let { configStore.getSession(it) }
        val resolvedMode = resolveHarnessMode(harnessMode, fallback = session?.harnessMode)
        val registeredTools = buildRegisteredToolSpecs(
            configStore = configStore,
            magpieClient = magpieClient,
            dovetClient = dovetClient,
            crossDeviceBridge = crossDeviceBridge,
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
