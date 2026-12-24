package dev.tanner.osmat.keepalive

import dev.tanner.osmat.magpie.MagpieCloudGatewayClient
import dev.tanner.osmat.security.GatewayModelProfiles
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.OutputStream
import java.net.URLEncoder
import java.nio.charset.StandardCharsets

/**
 * Android Loopback Dispatcher for Cloud-Only Read-Only Magpie `:3425` Plugin routes (`/v1/plugins/magpie/...`)
 * and metadata-preserving `/v1/models/probe`.
 *
 * Author: Tanner
 *
 * Mounted directly in [LoopbackControlServer] before [LoopbackV2Routes] to keep `LoopbackV2Routes.kt`
 * untouched and well under the 800-line engineering cap.
 */
internal class LoopbackMagpieRoutes(
    private val json: Json,
    private val configStore: SecureConfigStore,
    private val magpieClient: MagpieCloudGatewayClient,
) {
    fun tryHandle(
        req: LoopbackHttpCodec.ParsedHttpRequest,
        output: OutputStream,
        loopbackHost: String,
        boundPort: Int,
        keepAlive: Boolean = false,
    ): Boolean {
        fun reply(status: Int, body: String): Boolean {
            LoopbackHttpCodec.writeJsonResponse(output, status, body, loopbackHost, boundPort, keepAlive)
            return true
        }

        // Preserve full RawMagpieModel metadata (`reasoning`, `context_window`, `modalities`, `magpie_price`)
        // on Android standalone model probe without growing 771-line LoopbackV2Routes.kt.
        if (req.method == "GET" && req.path == "/v1/models/probe") {
            val res = magpieClient.probeModelsWithMetadata(explicitProbe = false)
            return reply(res.status, res.bodyJson)
        }

        if (req.method == "POST" && req.path == "/v1/models/probe") {
            val body = parseBody(req.body)
                ?: return reply(400, """{"ok":false,"connected":false,"models":[],"data":[],"error":"invalid_json","message":"请求格式无效。"}""")
            val baseOverride = body["baseUrl"].strOrNull() ?: body["apiBaseUrl"].strOrNull()
            val explicitKey = body["apiKey"].strOrNull() ?: body["upstreamApiKey"].strOrNull()
            val explicitClear = body["clearApiKey"].boolOrNull() == true || body["clearUpstreamApiKey"].boolOrNull() == true
            val profileId = body["profileId"].strOrNull()
            val gatewaySnapshot = configStore.getGatewayConfig()
            val effectiveBase = baseOverride?.trim().orEmpty().ifEmpty { gatewaySnapshot.apiBaseUrl }
            val profileSavedKey = if (explicitKey.isNullOrBlank() && !explicitClear) {
                GatewayModelProfiles.resolveProfileApiKeyForProbe(gatewaySnapshot.modelProfiles, profileId, effectiveBase)
            } else {
                null
            }
            val resolvedKey = when {
                !explicitKey.isNullOrBlank() -> explicitKey
                profileSavedKey != null -> profileSavedKey.ifEmpty { null }
                else -> null
            }
            val resolvedClear = explicitClear || (explicitKey.isNullOrBlank() && profileSavedKey != null && profileSavedKey.isEmpty())
            val res = magpieClient.probeModelsWithMetadata(
                baseUrlOverride = baseOverride,
                apiKeyOverride = resolvedKey,
                clearApiKey = resolvedClear,
                explicitProbe = true,
            )
            return reply(res.status, res.bodyJson)
        }

        if (!req.path.startsWith("/v1/plugins/magpie")) return false

        if (req.method == "GET" && req.path == "/v1/plugins/magpie/config") {
            val payload = buildJsonObject {
                put("ok", true)
                put("config", magpieClient.publicConfigJson())
            }
            return reply(200, payload.toString())
        }

        if ((req.method == "PATCH" || req.method == "PUT" || req.method == "POST") && req.path == "/v1/plugins/magpie/config") {
            val body = parseBody(req.body) ?: return reply(400, """{"ok":false,"error":"invalid_json"}""")
            val mcpList = body["enabledMcpServers"].arrOrNull()?.mapNotNull { it.strOrNull() }
            configStore.saveMagpiePluginConfig(
                enabled = body["enabled"].boolOrNull(),
                reusePrimaryEndpoint = body["reusePrimaryEndpoint"].boolOrNull(),
                baseUrl = body["baseUrl"].strOrNull(),
                apiKey = body["apiKey"].strOrNull(),
                clearApiKey = body["clearApiKey"].boolOrNull() == true,
                cfClientId = body["cfClientId"].strOrNull(),
                cfClientSecret = body["cfClientSecret"].strOrNull(),
                clearCfSecret = body["clearCfSecret"].boolOrNull() == true,
                pinnedAccount = body["pinnedAccount"].strOrNull(),
                enabledMcpServers = mcpList,
            )
            magpieClient.clearDashboardCache()
            val payload = buildJsonObject {
                put("ok", true)
                put("config", magpieClient.publicConfigJson())
            }
            return reply(200, payload.toString())
        }

        if (req.method == "POST" && req.path == "/v1/plugins/magpie/probe") {
            val body = parseBody(req.body) ?: return reply(400, """{"ok":false,"error":"invalid_json"}""")
            val res = magpieClient.probe(
                baseUrlOverride = body["baseUrl"].strOrNull(),
                apiKeyOverride = body["apiKey"].strOrNull(),
                cfClientIdOverride = body["cfClientId"].strOrNull(),
                cfClientSecretOverride = body["cfClientSecret"].strOrNull(),
                clearApiKey = body["clearApiKey"].boolOrNull() == true,
                clearCfSecret = body["clearCfSecret"].boolOrNull() == true,
                reusePrimaryEndpointOverride = body["reusePrimaryEndpoint"].boolOrNull(),
            )
            return reply(res.status, res.bodyJson)
        }

        // Enforce `enabled` on all proxy routes (except `/config` and `/probe` above)
        val pluginCfg = configStore.getMagpiePluginConfig()
        if (!pluginCfg.enabled) {
            return reply(403, MagpieCloudGatewayClient.DISABLED_PLUGIN_BODY)
        }

        if (req.method == "GET" && req.path == "/v1/plugins/magpie/dashboard") {
            val window = req.query["window"]?.trim().orEmpty().ifEmpty { "24h" }
            val forceRefresh = req.query["refresh"] == "1"
            val res = magpieClient.dashboard(window, forceRefresh)
            return reply(res.status, res.bodyJson)
        }

        if (req.method == "GET" && req.path == "/v1/plugins/magpie/models") {
            val res = magpieClient.proxyJson(
                "GET",
                "/v1/models",
                extraHeaders = mapOf("X-Magpie-Prices" to "1", "X-Magpie-Drawers" to "1"),
            )
            if (!res.ok) return reply(res.status, res.bodyJson)
            val parsed = json.parseObjectOrNull(res.bodyJson)
            val modelsArr = (parsed?.get("models") ?: parsed?.get("data")).arrOrNull() ?: JsonArray(emptyList())
            val envelope = buildJsonObject {
                put("ok", true)
                put("count", modelsArr.size)
                put("models", modelsArr)
                put("data", modelsArr)
            }
            return reply(200, envelope.toString())
        }

        if (req.method == "GET" && req.path == "/v1/plugins/magpie/statusline") {
            val res = magpieClient.proxyJson("GET", "/v1/magpie/statusline?format=json")
            if (!res.ok) return reply(res.status, res.bodyJson)
            val parsedObj = json.parseObjectOrNull(res.bodyJson)
            val statuslineObj = parsedObj?.get("statusline").objOrNull() ?: buildJsonObject {
                put("ok", true)
                val txt = parsedObj?.get("text").strOrNull()
                    ?: parsedObj?.get("line").strOrNull()
                    ?: parsedObj?.get("summary").strOrNull()
                    ?: res.rawText.trim()
                put("text", txt)
                put("compact", parsedObj?.get("compact").strOrNull() ?: txt.take(64))
                if (parsedObj != null) {
                    for ((k, v) in parsedObj) {
                        if (k != "ok" && k != "text" && k != "compact") put(k, v)
                    }
                }
            }
            val envelope = buildJsonObject {
                put("ok", true)
                put("statusline", statuslineObj)
            }
            return reply(200, envelope.toString())
        }

        if (req.method == "GET" && req.path == "/v1/plugins/magpie/quotas") {
            val res = magpieClient.proxyJson("GET", "/v1/magpie/quotas/cards")
            return reply(res.status, res.bodyJson)
        }

        if (req.method == "POST" && req.path == "/v1/plugins/magpie/quotas/refresh") {
            val refresh = magpieClient.proxyJson("POST", "/v1/magpie/quotas/refresh", "{}")
            if (!refresh.ok) return reply(refresh.status, refresh.bodyJson)
            magpieClient.clearDashboardCache()
            val cards = magpieClient.proxyJson("GET", "/v1/magpie/quotas/cards")
            return reply(cards.status, cards.bodyJson)
        }

        if (req.method == "GET" && req.path == "/v1/plugins/magpie/accounts") {
            val res = magpieClient.proxyJson("GET", "/v1/magpie/accounts")
            if (!res.ok) return reply(res.status, res.bodyJson)
            val el = runCatching { json.parseToJsonElement(res.bodyJson) }.getOrNull()
            val accountsArr = when (el) {
                is JsonArray -> el
                is JsonObject -> (el["accounts"] ?: el["data"]) as? JsonArray ?: JsonArray(emptyList())
                else -> JsonArray(emptyList())
            }
            val envelope = buildJsonObject {
                put("ok", true)
                put("accounts", accountsArr)
            }
            return reply(200, envelope.toString())
        }

        if (req.method == "GET" && req.path == "/v1/plugins/magpie/usage") {
            val win = req.query["window"]?.trim().orEmpty().ifEmpty { "24h" }
            val res = magpieClient.getUsage(win)
            return reply(res.status, res.bodyJson)
        }

        if (req.method == "GET" && req.path == "/v1/plugins/magpie/usage/requests") {
            val limit = req.query["limit"]?.toIntOrNull()?.coerceIn(1, 100) ?: 30
            val parts = mutableListOf("limit=$limit")
            req.query["cursor"]?.trim()?.takeIf { it.isNotEmpty() }?.let {
                parts.add("cursor=${URLEncoder.encode(it, StandardCharsets.UTF_8.name())}")
            }
            req.query["model"]?.trim()?.takeIf { it.isNotEmpty() }?.let {
                parts.add("model=${URLEncoder.encode(it, StandardCharsets.UTF_8.name())}")
            }
            val res = magpieClient.proxyJson("GET", "/v1/magpie/usage/requests?${parts.joinToString("&")}")
            return reply(res.status, res.bodyJson)
        }

        if (req.method == "POST" && req.path == "/v1/plugins/magpie/usage/requests") {
            val body = parseBody(req.body) ?: return reply(400, """{"ok":false,"error":"invalid_json"}""")
            val res = magpieClient.proxyJson("POST", "/v1/magpie/usage/requests", body.toString())
            return reply(res.status, res.bodyJson)
        }

        if (req.method == "GET" && req.path == "/v1/plugins/magpie/concurrency") {
            val res = magpieClient.proxyJson("GET", "/v1/magpie/concurrency")
            return reply(res.status, res.bodyJson)
        }

        if (req.method == "GET" && req.path == "/v1/plugins/magpie/limit") {
            val res = magpieClient.getKeyLimit()
            return reply(res.status, res.bodyJson)
        }

        if (req.method == "GET" && req.path == "/v1/plugins/magpie/route") {
            val sid = req.query["session"]?.trim().orEmpty()
            if (sid.isEmpty()) return reply(400, """{"ok":false,"error":"missing_session"}""")
            val enc = URLEncoder.encode(sid, StandardCharsets.UTF_8.name())
            val res = magpieClient.proxyJson("GET", "/v1/magpie/route?session=$enc")
            return reply(res.status, res.bodyJson)
        }

        if (req.method == "GET" && req.path == "/v1/plugins/magpie/trace") {
            val limit = req.query["limit"]?.toIntOrNull()?.coerceIn(1, 100) ?: 30
            val res = magpieClient.proxyJson("GET", "/v1/magpie/trace?limit=$limit")
            return reply(res.status, res.bodyJson)
        }

        if (req.method == "GET" && req.path == "/v1/plugins/magpie/mcp") {
            val res = magpieClient.proxyJson("GET", "/v1/magpie/mcp")
            if (!res.ok) return reply(res.status, res.bodyJson)
            val el = runCatching { json.parseToJsonElement(res.bodyJson) }.getOrNull()
            val rawServers = when (el) {
                is JsonArray -> el
                is JsonObject -> (el["servers"] ?: el["data"]) as? JsonArray ?: JsonArray(emptyList())
                else -> JsonArray(emptyList())
            }
            val normalizedServers = buildJsonArray {
                for (item in rawServers) {
                    if (item is JsonPrimitive && item.isString) {
                        val name = item.content.trim()
                        if (name.isNotEmpty()) {
                            add(
                                buildJsonObject {
                                    put("name", name)
                                    put("endpoint", "/v1/magpie/mcp/${URLEncoder.encode(name, StandardCharsets.UTF_8.name()).replace("+", "%20")}")
                                    put("enabled", true)
                                },
                            )
                        }
                    } else if (item is JsonObject) {
                        add(item)
                    }
                }
            }
            val envelope = buildJsonObject {
                put("ok", true)
                put("servers", normalizedServers)
            }
            return reply(200, envelope.toString())
        }

        if (req.method == "POST" && req.path == "/v1/plugins/magpie/mcp/tools") {
            val body = parseBody(req.body) ?: return reply(400, """{"ok":false,"error":"invalid_json"}""")
            val server = body["server"].strOrNull()?.trim().orEmpty()
            if (server.isEmpty()) {
                return reply(400, """{"ok":false,"error":"invalid_mcp_server","message":"Field `server` is required."}""")
            }
            if (server !in pluginCfg.enabledMcpServers) {
                return reply(403, mcpServerNotEnabledBody(server))
            }
            val res = magpieClient.listMcpTools(server)
            return reply(res.status, res.bodyJson)
        }

        if (req.method == "POST" && req.path == "/v1/plugins/magpie/mcp/call") {
            val body = parseBody(req.body) ?: return reply(400, """{"ok":false,"error":"invalid_json"}""")
            val server = body["server"].strOrNull()?.trim().orEmpty()
            val tool = body["tool"].strOrNull()?.trim().orEmpty()
            if (server.isEmpty() || tool.isEmpty()) {
                return reply(400, """{"ok":false,"error":"invalid_mcp_call","message":"Fields `server` and `tool` are required."}""")
            }
            if (server !in pluginCfg.enabledMcpServers) {
                return reply(403, mcpServerNotEnabledBody(server))
            }
            val args = body["arguments"].objOrNull() ?: buildJsonObject {}
            val res = magpieClient.callMcpTool(server, tool, args)
            return reply(res.status, res.bodyJson)
        }

        return false
    }

    private fun mcpServerNotEnabledBody(server: String): String = buildJsonObject {
        put("ok", false)
        put("code", "MAGPIE_MCP_SERVER_NOT_ENABLED")
        put("error", "MAGPIE_MCP_SERVER_NOT_ENABLED")
        put("message", "MCP server \"$server\" is not enabled in Magpie plugin settings.")
    }.toString()

    private fun parseBody(raw: String): JsonObject? =
        if (raw.isBlank()) buildJsonObject {} else json.parseObjectOrNull(raw)
}
