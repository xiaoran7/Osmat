package dev.tanner.osmat.magpie

import dev.tanner.osmat.agenthub.AgentHubHttpCancelSupport
import dev.tanner.osmat.keepalive.HttpOriginGuard
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.LoopbackHttpSupport
import dev.tanner.osmat.keepalive.arrOrNull
import dev.tanner.osmat.keepalive.boolOrNull
import dev.tanner.osmat.keepalive.objOrNull
import dev.tanner.osmat.keepalive.parseObjectOrNull
import dev.tanner.osmat.keepalive.strOrNull
import dev.tanner.osmat.security.GatewayModelProfiles
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.ByteArrayOutputStream
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URI
import java.net.URLEncoder
import java.net.UnknownHostException
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.time.Instant
import java.util.concurrent.Callable
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Pure-JDK Cloud-Only Read-Only Magpie `:3425` Gateway Client (`MagpieCloudGatewayClient.kt`).
 *
 * Author: Tanner
 *
 * Zero Ktor/OkHttp dependencies (keeps Android Edge APK lean).
 * Strictly proxies read-only `:3425` telemetry, quotas, usage, trace, route & Streamable HTTP MCP endpoints.
 * Executes probe/dashboard fan-outs concurrently, blocks 3xx redirects, and NEVER touches `:3430`.
 */
class MagpieCloudGatewayClient(
    private val configStore: SecureConfigStore,
    private val json: Json = Json { ignoreUnknownKeys = true },
    internal val coalescedWaitTimeoutMs: Long = DEFAULT_COALESCED_WAIT_TIMEOUT_MS,
) {
    data class ResolvedConnection(
        val baseUrl: String,
        val apiKey: String,
        val cfClientId: String,
        val cfClientSecret: String,
        val pinnedAccount: String,
        val originBound: Boolean = true,
    )

    data class ValidatedEndpoint(
        val baseUrl: String,
        val isHttps: Boolean,
    )

    data class GatewayCallResult(
        val ok: Boolean,
        val status: Int,
        val bodyJson: String,
        val heldKey: Boolean = false,
        val errorCode: String? = null,
        val rawText: String = "",
        val upstreamStatus: Int? = null,
    )

    private class PayloadTooLargeException : Exception("Upstream response exceeded 512 KiB limit.")
    private class RequestAbortedException : Exception("Magpie Gateway request cancelled by caller.")

    private val dashboardCache = MagpieFanoutCoordinator.DashboardCache(
        ttlMs = DASHBOARD_CACHE_TTL_MS,
        maxEntries = MAX_DASHBOARD_CACHE_ENTRIES,
        coalescedWaitTimeoutMs = coalescedWaitTimeoutMs,
    )

    fun clearDashboardCache() = dashboardCache.clear()

    fun resolveEffectiveConnection(reusePrimaryEndpointOverride: Boolean? = null): ResolvedConnection =
        resolveEffectiveConnectionFromSnapshots(
            pluginCfg = configStore.getMagpiePluginConfig(),
            primary = configStore.getGatewayConfig(),
            reusePrimaryEndpointOverride = reusePrimaryEndpointOverride,
        )

    private fun resolveEffectiveConnectionFromSnapshots(
        pluginCfg: SecureConfigStore.MagpiePluginConfig,
        primary: SecureConfigStore.StandaloneGatewayConfig,
        reusePrimaryEndpointOverride: Boolean? = null,
    ): ResolvedConnection {
        val primaryBase = primary.apiBaseUrl.trim()
        val effectiveReusePrimary = reusePrimaryEndpointOverride ?: pluginCfg.reusePrimaryEndpoint
        val baseUrl = if (effectiveReusePrimary) primaryBase else pluginCfg.baseUrl.trim()
        val currentOrigin = HttpOriginGuard.extractNormalizedOrigin(baseUrl)
        val originBound = currentOrigin.isNotEmpty() &&
            (!effectiveReusePrimary || (pluginCfg.boundOrigin.isNotEmpty() && pluginCfg.boundOrigin == currentOrigin))
        val storedCredsMatchOrigin = currentOrigin.isNotEmpty() &&
            pluginCfg.credentialOrigin.isNotEmpty() &&
            pluginCfg.credentialOrigin == currentOrigin
        var apiKey = if (effectiveReusePrimary || !storedCredsMatchOrigin) "" else pluginCfg.apiKey.trim()
        if (apiKey.isEmpty() && effectiveReusePrimary && baseUrl.isNotEmpty() && primaryBase.isNotEmpty() &&
            HttpOriginGuard.isSameOrigin(baseUrl, primaryBase)
        ) {
            apiKey = primary.apiKey.trim()
        }
        if (apiKey.isEmpty() && effectiveReusePrimary && storedCredsMatchOrigin) {
            apiKey = pluginCfg.apiKey.trim()
        }
        return ResolvedConnection(
            baseUrl = baseUrl,
            apiKey = apiKey,
            cfClientId = if (storedCredsMatchOrigin) pluginCfg.cfClientId.trim() else "",
            cfClientSecret = if (storedCredsMatchOrigin) pluginCfg.cfClientSecret.trim() else "",
            pinnedAccount = if (storedCredsMatchOrigin) pluginCfg.pinnedAccount.trim() else "",
            originBound = originBound,
        )
    }

    fun publicConfigJson(): JsonObject {
        val cfg = configStore.getMagpiePluginConfig()
        val eff = resolveEffectiveConnectionFromSnapshots(cfg, configStore.getGatewayConfig())
        return cfg.toPublicJson(eff.baseUrl, eff.apiKey, eff.cfClientId, eff.cfClientSecret.isNotBlank(), eff.pinnedAccount)
    }

    fun probeModelsWithMetadata(
        baseUrlOverride: String? = null,
        apiKeyOverride: String? = null,
        clearApiKey: Boolean = false,
        explicitProbe: Boolean = false,
        profileId: String? = null,
    ): GatewayCallResult {
        val primary = configStore.getGatewayConfig()
        val plugin = configStore.getMagpiePluginConfig()
        val primaryBase = primary.apiBaseUrl.trim()
        val effPlugin = if (plugin.enabled) resolveEffectiveConnectionFromSnapshots(plugin, primary) else null
        val rawOverride = baseUrlOverride?.trim().orEmpty()
        val targetBase = rawOverride.ifEmpty { primaryBase.ifEmpty { effPlugin?.baseUrl.orEmpty() } }
        if (targetBase.isEmpty()) {
            return if (explicitProbe) {
                GatewayCallResult(
                    ok = false,
                    status = 400,
                    bodyJson = """{"ok":false,"connected":false,"count":0,"models":[],"data":[],"error":"MODEL_ENDPOINT_NOT_CONFIGURED","message":"请先填写模型接口地址后再拉取模型列表。"}""",
                    errorCode = "MODEL_ENDPOINT_NOT_CONFIGURED",
                )
            } else {
                GatewayCallResult(true, 200, """{"ok":true,"count":0,"models":[],"data":[]}""")
            }
        }
        val sameOriginWithPrimary = primaryBase.isNotEmpty() &&
            (rawOverride.isEmpty() || HttpOriginGuard.isSameOrigin(targetBase, primaryBase))
        val sameOriginWithPlugin = effPlugin != null && effPlugin.originBound && effPlugin.baseUrl.isNotBlank() &&
            HttpOriginGuard.isSameOrigin(targetBase, effPlugin.baseUrl)
        val canUsePluginCf = plugin.enabled &&
            sameOriginWithPlugin &&
            targetBase.startsWith("https://", ignoreCase = true)
        val cfId = if (canUsePluginCf) effPlugin.cfClientId else ""
        val cfSec = if (canUsePluginCf) effPlugin.cfClientSecret else ""

        val rawKeyOverride = apiKeyOverride?.trim().orEmpty()
        val savedMasked = primary.toPublicJson()["apiKeyMasked"].strOrNull().orEmpty()
        val hasExplicitKey = rawKeyOverride.isNotEmpty() && !isMaskedApiKeyPlaceholder(rawKeyOverride, savedMasked)
        val profileSavedKey = if (!hasExplicitKey && !clearApiKey) {
            GatewayModelProfiles.resolveProfileApiKeyForProbe(primary.modelProfiles, profileId, targetBase)
        } else {
            null
        }
        val effectiveKey = when {
            hasExplicitKey -> rawKeyOverride
            clearApiKey -> ""
            profileSavedKey != null -> profileSavedKey
            sameOriginWithPrimary && primary.apiKey.isNotBlank() -> primary.apiKey.trim()
            sameOriginWithPlugin -> effPlugin.apiKey
            else -> ""
        }
        val conn = ResolvedConnection(
            baseUrl = targetBase,
            apiKey = effectiveKey,
            cfClientId = cfId,
            cfClientSecret = cfSec,
            pinnedAccount = "",
        )
        val validated = validateEndpoint(conn.baseUrl, cfId.isNotBlank() || cfSec.isNotBlank())
        if (validated == null) {
            val reason = MagpieModelProbeSupport.describeInvalidEndpoint(conn.baseUrl)
            val errBody = buildJsonObject {
                put("ok", false)
                put("connected", false)
                put("count", 0)
                put("models", JsonArray(emptyList()))
                put("data", JsonArray(emptyList()))
                put("error", "invalid_api_url")
                put("message", reason)
            }.toString()
            return GatewayCallResult(false, if (explicitProbe) 400 else 200, errBody, errorCode = "invalid_api_url")
        }
        val probeSpec = MagpieModelProbeSupport.resolveModelProbeSpec(
            conn.baseUrl,
            effectiveKey,
            includeMagpieHeaders = plugin.enabled && sameOriginWithPlugin,
        )
        val endpointUrl = "${validated.baseUrl}${probeSpec.path}"
        val outcome = MagpieModelProbeSupport.collectProbeModels(json, probeSpec) { pagePath, pageTimeoutMs ->
            executeRaw(validated, conn, "GET", pagePath, null, probeSpec.extraHeaders, pageTimeoutMs, probeSpec.omitBearerAuth)
        }
        val parsedList = when (outcome) {
            is MagpieModelProbeSupport.ModelProbePagesOutcome.UpstreamError -> {
                val res = outcome.result
                val errMessage = MagpieModelProbeSupport.formatModelProbeFailure(json, endpointUrl, res, effectiveKey, conn.cfClientSecret)
                val errCode = res.errorCode ?: "UPSTREAM_HTTP_${res.status}"
                val out = buildJsonObject {
                    put("ok", false)
                    put("connected", false)
                    put("endpoint", endpointUrl)
                    put("count", 0)
                    put("models", JsonArray(emptyList()))
                    put("data", JsonArray(emptyList()))
                    put("upstreamStatus", res.status)
                    put("error", errCode)
                    put("message", errMessage)
                }
                return GatewayCallResult(false, 502, out.toString(), errorCode = errCode)
            }
            MagpieModelProbeSupport.ModelProbePagesOutcome.InvalidPayload -> {
                val out = buildJsonObject {
                    put("ok", false)
                    put("connected", false)
                    put("endpoint", endpointUrl)
                    put("count", 0)
                    put("models", JsonArray(emptyList()))
                    put("data", JsonArray(emptyList()))
                    put("error", "UPSTREAM_INVALID_PAYLOAD")
                    put("message", "接口响应中未包含 data[] 或 models[] 模型列表。")
                }
                return GatewayCallResult(false, if (explicitProbe) 502 else 200, out.toString(), errorCode = "UPSTREAM_INVALID_PAYLOAD")
            }
            is MagpieModelProbeSupport.ModelProbePagesOutcome.Success -> outcome.models
        }
        if (parsedList.isEmpty() && explicitProbe) {
            val out = buildJsonObject {
                put("ok", false)
                put("connected", false)
                put("endpoint", endpointUrl)
                put("count", 0)
                put("models", JsonArray(emptyList()))
                put("data", JsonArray(emptyList()))
                put("error", "UPSTREAM_EMPTY_MODELS")
                put("message", "接口连接成功，但未返回可用的对话模型。")
            }
            return GatewayCallResult(false, 502, out.toString(), errorCode = "UPSTREAM_EMPTY_MODELS")
        }
        val out = buildJsonObject {
            put("ok", true)
            put("connected", true)
            put("endpoint", endpointUrl)
            put("count", parsedList.size)
            put("data", parsedList)
            put("models", parsedList)
        }
        return GatewayCallResult(true, 200, out.toString())
    }

    fun probe(
        baseUrlOverride: String? = null,
        apiKeyOverride: String? = null,
        cfClientIdOverride: String? = null,
        cfClientSecretOverride: String? = null,
        clearApiKey: Boolean = false,
        clearCfSecret: Boolean = false,
        reusePrimaryEndpointOverride: Boolean? = null,
    ): GatewayCallResult {
        val eff = resolveEffectiveConnection(reusePrimaryEndpointOverride)
        val conn = MagpieModelProbeSupport.resolveProbeConnection(
            eff = eff,
            baseUrlOverride = baseUrlOverride,
            apiKeyOverride = apiKeyOverride,
            cfClientIdOverride = cfClientIdOverride,
            cfClientSecretOverride = cfClientSecretOverride,
            clearApiKey = clearApiKey,
            clearCfSecret = clearCfSecret,
            reusePrimaryEndpointOverride = reusePrimaryEndpointOverride,
        )
        val validated = validateEndpoint(conn.baseUrl, conn.cfClientId.isNotBlank() || conn.cfClientSecret.isNotBlank())
            ?: return invalidEndpointResult(conn.baseUrl)

        val probeHandle = MagpieFanoutCoordinator.FanoutHandle()
        val results = MagpieFanoutCoordinator.SHARED.execute(
            mapOf(
                "hello" to Callable { executeRaw(validated, conn, "GET", "/api/hello", null, emptyMap(), 3_500, isCancelled = probeHandle::isCancelled, onAbortableConnection = probeHandle.newCallAbortHookRegistrar()) },
                "limit" to Callable { executeRaw(validated, conn, "GET", "/v1/magpie/limit", null, emptyMap(), 3_500, isCancelled = probeHandle::isCancelled, onAbortableConnection = probeHandle.newCallAbortHookRegistrar()) },
                "statusline" to Callable { executeRaw(validated, conn, "GET", "/v1/magpie/statusline?format=json", null, emptyMap(), 3_500, allowPlainText = true, isCancelled = probeHandle::isCancelled, onAbortableConnection = probeHandle.newCallAbortHookRegistrar()) },
                "models" to Callable {
                    executeRaw(
                        validated,
                        conn,
                        "GET",
                        "/v1/models",
                        null,
                        mapOf("X-Magpie-Prices" to "1", "X-Magpie-Drawers" to "1"),
                        3_500,
                        isCancelled = probeHandle::isCancelled,
                        onAbortableConnection = probeHandle.newCallAbortHookRegistrar(),
                    )
                },
            ),
            4_500L,
            probeHandle,
        )
        val hello = results["hello"]!!
        val limit = results["limit"]!!
        val statusline = results["statusline"]!!
        val models = results["models"]!!

        val modelsCount = if (models.ok) {
            MagpieModelProbeSupport.extractChatModelsArray(json, models.bodyJson)?.size
                ?: json.parseObjectOrNull(models.bodyJson)?.let { obj ->
                    (obj["data"] ?: obj["models"]).arrOrNull()?.size
                }
                ?: 0
        } else 0
        val limitObj = if (limit.ok) MagpiePayloadNormalizer.normalizeKeyLimit(parseObj(limit.bodyJson)) else null
        val heldKey = statusline.heldKey ||
            limitObj?.get("held").boolOrNull() == true ||
            limitObj?.get("full").boolOrNull() == false
        val reachable = hello.ok || limit.ok || statusline.ok || models.ok
        val probeResults = listOf(hello, limit, statusline, models)
        val invalidResp = !reachable && probeResults.any { it.errorCode == "MAGPIE_INVALID_RESPONSE" }
        val errCode = if (invalidResp) "MAGPIE_INVALID_RESPONSE" else if (!reachable) "MAGPIE_GATEWAY_UNREACHABLE" else null
        val failureSummary = if (!reachable) {
            MagpieErrorRedactionSupport.summarizeProbeFailure(json, probeResults, listOf(conn.apiKey, conn.cfClientSecret))
        } else {
            null
        }

        val out = buildJsonObject {
            put("ok", reachable)
            put("baseUrl", validated.baseUrl)
            put("modelsCount", modelsCount)
            put("heldKey", heldKey)
            if (hello.ok) parseObj(hello.bodyJson)?.let { put("hello", it) }
            if (limitObj != null) put("limit", limitObj)
            if (statusline.ok) put("statusline", MagpiePayloadNormalizer.normalizeStatuslinePayload(json, statusline.bodyJson, statusline.rawText.ifBlank { statusline.bodyJson }))
            if (!reachable) {
                put("error", errCode!!)
                if (invalidResp) put("code", errCode)
                failureSummary?.causeCode?.let { put("causeCode", it) }
                failureSummary?.upstreamStatus?.let { put("upstreamStatus", it) }
                val failureDetail = failureSummary?.detail
                val message = when {
                    invalidResp -> "Magpie Gateway returned non-JSON response."
                    !failureDetail.isNullOrBlank() -> "无法连通该 Magpie 网关地址：$failureDetail"
                    else -> "无法连通该 Magpie 网关地址，请检查网络或鉴权。"
                }
                put("message", message)
            }
        }
        return GatewayCallResult(
            ok = reachable,
            status = if (reachable) 200 else 502,
            bodyJson = out.toString(),
            heldKey = heldKey,
            errorCode = errCode,
            upstreamStatus = failureSummary?.upstreamStatus,
        )
    }

    fun getKeyLimit(): GatewayCallResult {
        val res = proxyJson("GET", "/v1/magpie/limit")
        if (!res.ok) return res
        val normalized = MagpiePayloadNormalizer.normalizeKeyLimit(parseObj(res.bodyJson))
        val held = normalized["held"].boolOrNull() == true || normalized["full"].boolOrNull() == false
        return GatewayCallResult(true, 200, normalized.toString(), heldKey = held)
    }

    fun getUsage(window: String = "24h"): GatewayCallResult {
        val normWin = window.trim().ifEmpty { "24h" }
        val encWin = URLEncoder.encode(normWin, StandardCharsets.UTF_8.name())
        val res = proxyJson("GET", "/v1/magpie/usage?window=$encWin")
        if (!res.ok) return res
        val normalized = MagpiePayloadNormalizer.normalizeUsageSummary(parseObj(res.bodyJson), normWin)
        return GatewayCallResult(true, 200, normalized.toString())
    }

    fun dashboard(window: String = "24h", forceRefresh: Boolean = false): GatewayCallResult {
        val pluginCfg = configStore.getMagpiePluginConfig()
        if (!pluginCfg.enabled) return disabledPluginResult()
        val eff = resolveEffectiveConnection()
        if (eff.baseUrl.isNotBlank() && !eff.originBound) return MagpieModelProbeSupport.originChangedResult()
        if (eff.baseUrl.isBlank()) {
            val empty = buildJsonObject {
                put("ok", false); put("configured", false); put("enabled", pluginCfg.enabled)
                put("probedAt", Instant.now().toString()); put("effectiveBaseUrl", "")
                put("heldKeyMode", false); put("degradedEndpoints", JsonArray(emptyList()))
            }
            return GatewayCallResult(true, 200, empty.toString())
        }
        val validated = validateEndpoint(eff.baseUrl, eff.cfClientId.isNotBlank() || eff.cfClientSecret.isNotBlank())
            ?: return invalidEndpointResult(eff.baseUrl)
        val normWin = window.trim().ifEmpty { "24h" }
        val cacheKey = "${validated.baseUrl}|${credentialDigest(eff)}|$normWin|${if (pluginCfg.enabled) 1 else 0}"
        return dashboardCache.getOrFetch(cacheKey, forceRefresh) { handle ->
            fetchDashboardUncached(validated, eff, pluginCfg.enabled, normWin, handle)
        }
    }

    private fun fetchDashboardUncached(
        validated: ValidatedEndpoint,
        eff: ResolvedConnection,
        enabled: Boolean,
        normWin: String,
        handle: MagpieFanoutCoordinator.FanoutHandle,
    ): Pair<GatewayCallResult, Boolean> {
        val encWin = URLEncoder.encode(normWin, StandardCharsets.UTF_8.name())
        val endpoints = linkedMapOf(
            "hello" to "/api/hello",
            "limit" to "/v1/magpie/limit",
            "statusline" to "/v1/magpie/statusline?format=json",
            "quotas" to "/v1/magpie/quotas/cards",
            "accounts" to "/v1/magpie/accounts",
            "usage" to "/v1/magpie/usage?window=$encWin",
            "usage_requests" to "/v1/magpie/usage/requests?limit=25",
            "concurrency" to "/v1/magpie/concurrency",
            "trace" to "/v1/magpie/trace?limit=25",
            "mcp" to "/v1/magpie/mcp",
        )
        val tasks = endpoints.mapValues { (name, path) ->
            Callable {
                executeRaw(
                    validated,
                    eff,
                    "GET",
                    path,
                    null,
                    emptyMap(),
                    4_500,
                    allowPlainText = name == "statusline",
                    isCancelled = handle::isCancelled,
                    onAbortableConnection = handle.newCallAbortHookRegistrar(),
                )
            }
        }
        val resMap = MagpieFanoutCoordinator.SHARED.execute(tasks, 6_000L, handle)
        return MagpiePayloadNormalizer.buildDashboardSnapshot(json, resMap, validated.baseUrl, enabled, normWin)
    }

    fun listMcpTools(
        server: String,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): GatewayCallResult {
        val clean = server.trim()
        if (!clean.matches(SAFE_MCP_SERVER_REGEX)) {
            return GatewayCallResult(false, 400, """{"ok":false,"server":"","tools":[],"error":"invalid_mcp_server"}""")
        }
        val eff = resolveEffectiveConnection()
        if (eff.baseUrl.isNotBlank() && !eff.originBound) return MagpieModelProbeSupport.originChangedResult()
        val validated = validateEndpoint(eff.baseUrl, eff.cfClientId.isNotBlank() || eff.cfClientSecret.isNotBlank())
            ?: return invalidEndpointResult(eff.baseUrl)
        val requestId = "osmat_list_${System.currentTimeMillis()}"
        val rpcBody = buildJsonObject {
            put("jsonrpc", "2.0")
            put("id", requestId)
            put("method", "tools/list")
            put("params", buildJsonObject {})
        }.toString()
        val res = executeRaw(
            validated,
            eff,
            "POST",
            "/v1/magpie/mcp/$clean",
            rpcBody,
            extraHeaders = mapOf("Accept" to "application/json, text/event-stream"),
            timeoutMs = 10_000,
            isCancelled = isCancelled,
            onAbortableConnection = onAbortableConnection,
        )
        return MagpiePayloadNormalizer.normalizeMcpToolsResult(
            json,
            clean,
            res,
            requestId,
            secretsToRedact = listOf(eff.apiKey, eff.cfClientSecret),
        )
    }

    fun callMcpTool(
        server: String,
        tool: String,
        arguments: JsonElement = buildJsonObject {},
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): GatewayCallResult {
        val cleanServer = server.trim()
        val cleanTool = tool.trim()
        if (!cleanServer.matches(SAFE_MCP_SERVER_REGEX) || cleanTool.isEmpty()) {
            return GatewayCallResult(false, 400, """{"ok":false,"server":"","tool":"","contentText":"","error":"invalid_mcp_call"}""")
        }
        val eff = resolveEffectiveConnection()
        if (eff.baseUrl.isNotBlank() && !eff.originBound) return MagpieModelProbeSupport.originChangedResult()
        val validated = validateEndpoint(eff.baseUrl, eff.cfClientId.isNotBlank() || eff.cfClientSecret.isNotBlank())
            ?: return invalidEndpointResult(eff.baseUrl)
        val secrets = listOf(eff.apiKey, eff.cfClientSecret)
        val requestId = "osmat_${System.currentTimeMillis()}"
        val rpcBody = buildJsonObject {
            put("jsonrpc", "2.0")
            put("id", requestId)
            put("method", "tools/call")
            put("params", buildJsonObject {
                put("name", cleanTool)
                put("arguments", arguments)
            })
        }.toString()
        val res = executeRaw(
            validated,
            eff,
            "POST",
            "/v1/magpie/mcp/$cleanServer",
            rpcBody,
            extraHeaders = mapOf("Accept" to "application/json, text/event-stream"),
            timeoutMs = 15_000,
            isCancelled = isCancelled,
            onAbortableConnection = onAbortableConnection,
        )
        if (!res.ok) {
            val safeErr = MagpieErrorRedactionSupport.redactText(res.errorCode ?: "HTTP_${res.status}", secrets)
            return GatewayCallResult(
                false,
                res.status,
                buildJsonObject {
                    put("ok", false)
                    put("server", cleanServer)
                    put("tool", cleanTool)
                    put("contentText", "")
                    put("error", safeErr)
                }.toString(),
                errorCode = res.errorCode?.let { MagpieErrorRedactionSupport.redactText(it, secrets) },
            )
        }
        val rpcObj = MagpiePayloadNormalizer.parseMcpRpcEnvelope(json, res.rawText.ifBlank { res.bodyJson }, requestId)
        return MagpiePayloadNormalizer.normalizeMcpCallResult(cleanServer, cleanTool, rpcObj, res.bodyJson, secrets)
    }

    fun proxyJson(
        method: String,
        upstreamPath: String,
        bodyJson: String? = null,
        extraHeaders: Map<String, String> = emptyMap(),
        timeoutMs: Int = 8_000,
        allowPlainText: Boolean = false,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): GatewayCallResult {
        val eff = resolveEffectiveConnection()
        if (eff.baseUrl.isNotBlank() && !eff.originBound) return MagpieModelProbeSupport.originChangedResult()
        val validated = validateEndpoint(eff.baseUrl, eff.cfClientId.isNotBlank() || eff.cfClientSecret.isNotBlank())
            ?: return invalidEndpointResult(eff.baseUrl)
        return executeRaw(
            validated,
            eff,
            method,
            upstreamPath,
            bodyJson,
            extraHeaders,
            timeoutMs,
            allowPlainText = allowPlainText,
            isCancelled = isCancelled,
            onAbortableConnection = onAbortableConnection,
        )
    }

    private fun executeRaw(
        validated: ValidatedEndpoint,
        connCfg: ResolvedConnection,
        method: String,
        upstreamPath: String,
        bodyJson: String?,
        extraHeaders: Map<String, String>,
        timeoutMs: Int,
        omitBearerAuth: Boolean = false,
        allowPlainText: Boolean = false,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): GatewayCallResult {
        if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled)) return abortedCallResult()
        val secrets = listOf(connCfg.apiKey, connCfg.cfClientSecret)
        val abortedByHook = AtomicBoolean(false)
        var conn: HttpURLConnection? = null
        var shouldDisconnect = false
        return try {
            val targetUrl = "${validated.baseUrl}${if (upstreamPath.startsWith("/")) upstreamPath else "/$upstreamPath"}"
            val opened = (URI(targetUrl).toURL().openConnection() as HttpURLConnection).apply {
                requestMethod = method
                instanceFollowRedirects = false
                connectTimeout = timeoutMs.coerceAtMost(5_000)
                readTimeout = timeoutMs
                setRequestProperty("Accept", extraHeaders["Accept"] ?: "application/json")
                setRequestProperty("User-Agent", "osmat-android-magpie/${LoopbackControlServer.SERVER_VERSION}")
                if (!omitBearerAuth && connCfg.apiKey.isNotBlank()) setRequestProperty("Authorization", "Bearer ${connCfg.apiKey}")
                if (validated.isHttps && connCfg.cfClientId.isNotBlank() && connCfg.cfClientSecret.isNotBlank()) {
                    setRequestProperty("CF-Access-Client-Id", connCfg.cfClientId)
                    setRequestProperty("CF-Access-Client-Secret", connCfg.cfClientSecret)
                }
                for ((k, v) in extraHeaders) setRequestProperty(k, v)
            }
            conn = opened
            if (!AgentHubHttpCancelSupport.registerAbortableConnection(opened, isCancelled, onAbortableConnection, abortedByHook)) {
                shouldDisconnect = true
                return abortedCallResult()
            }
            if (bodyJson != null && method == "POST") {
                opened.doOutput = true
                opened.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                opened.outputStream.use { it.write(bodyJson.toByteArray(StandardCharsets.UTF_8)) }
            }
            val code = LoopbackHttpSupport.readResponseCodeSafely(opened)
            if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled, abortedByHook)) {
                shouldDisconnect = true
                return abortedCallResult()
            }
            if (code in 300..399) {
                shouldDisconnect = true
                return GatewayCallResult(
                    ok = false,
                    status = 502,
                    bodyJson = """{"ok":false,"error":"MAGPIE_REDIRECT_BLOCKED","message":"Upstream redirect blocked."}""",
                    errorCode = "MAGPIE_REDIRECT_BLOCKED",
                    upstreamStatus = code,
                )
            }
            val stream = if (code in 200..299) opened.inputStream else opened.errorStream
            val rawText = stream?.use { readBoundedUtf8(it, isCancelled = isCancelled, abortedByHook = abortedByHook) }.orEmpty()
            val ok = code in 200..299
            if (ok) {
                val allowMcpSse = extraHeaders["Accept"]?.contains("text/event-stream", ignoreCase = true) == true
                MagpiePayloadNormalizer.validateSuccessBody(json, rawText, opened.contentType.orEmpty(), allowMcpSse, allowPlainText)
                    ?.let { return it }
                return GatewayCallResult(ok = true, status = code, bodyJson = rawText, rawText = rawText, upstreamStatus = code)
            }
            val safeRawText = MagpieErrorRedactionSupport.redactText(rawText, secrets)
            val redactedBody = MagpieErrorRedactionSupport.redactErrorBody(json, rawText, secrets)
            val errCode = extractErrorCode(redactedBody)?.let { MagpieErrorRedactionSupport.redactText(it, secrets) }
            val heldKey = code == 403 && errCode == "gateway_key_held"
            val trimmedRedacted = redactedBody.trim()
            val normalizedBody = if (trimmedRedacted.startsWith("{") || trimmedRedacted.startsWith("[")) {
                redactedBody
            } else {
                buildJsonObject {
                    put("ok", false)
                    put("text", safeRawText.take(2_000))
                    put("error", errCode ?: "HTTP_$code")
                }.toString()
            }
            GatewayCallResult(
                ok = false,
                status = code,
                bodyJson = normalizedBody,
                heldKey = heldKey,
                errorCode = errCode,
                rawText = safeRawText,
                upstreamStatus = code,
            )
        } catch (_: RequestAbortedException) {
            shouldDisconnect = true
            abortedCallResult()
        } catch (_: PayloadTooLargeException) {
            shouldDisconnect = true
            GatewayCallResult(
                ok = false,
                status = 502,
                bodyJson = """{"ok":false,"error":"MAGPIE_PAYLOAD_TOO_LARGE","code":"MAGPIE_PAYLOAD_TOO_LARGE","message":"Upstream response exceeded 512 KiB limit."}""",
                errorCode = "MAGPIE_PAYLOAD_TOO_LARGE",
            )
        } catch (err: Exception) {
            shouldDisconnect = true
            if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled, abortedByHook)) {
                return abortedCallResult()
            }
            val (errCode, rawMsg) = when (err) {
                is UnknownHostException -> "UPSTREAM_DNS_ERROR" to "无法解析模型网关域名（${err.message ?: validated.baseUrl}），请检查接口地址是否拼写正确。"
                is SocketTimeoutException -> "UPSTREAM_TIMEOUT" to "连接模型网关超时，请检查网络或代理设置。"
                is ConnectException -> "UPSTREAM_CONNECTION_REFUSED" to "无法连接到模型网关（${err.message ?: "连接被拒绝"}），请确认目标服务已启动。"
                else -> "MAGPIE_GATEWAY_UNREACHABLE" to (err.message ?: "Magpie gateway request failed")
            }
            val msg = MagpieErrorRedactionSupport.redactText(rawMsg, secrets)
            GatewayCallResult(
                ok = false,
                status = 502,
                bodyJson = buildJsonObject {
                    put("ok", false)
                    put("error", errCode)
                    put("message", msg)
                }.toString(),
                errorCode = errCode,
            )
        } finally {
            AgentHubHttpCancelSupport.clearAbortableConnection(onAbortableConnection)
            // Only disconnect on error/redirect/cancel so HttpURLConnection reuses pooled TLS Keep-Alive sockets.
            if (shouldDisconnect) runCatching { conn?.disconnect() }
        }
    }

    private fun abortedCallResult(): GatewayCallResult = GatewayCallResult(
        ok = false,
        status = 499,
        bodyJson = """{"ok":false,"error":"MAGPIE_REQUEST_ABORTED","code":"MAGPIE_REQUEST_ABORTED","message":"Magpie Gateway request cancelled by caller."}""",
        errorCode = "MAGPIE_REQUEST_ABORTED",
    )

    private fun extractErrorCode(raw: String): String? {
        val obj = parseObj(raw) ?: return null
        val errEl = obj["error"]
        val nested = errEl.objOrNull()?.get("code").strOrNull()
        if (!nested.isNullOrBlank()) return nested
        return obj["code"].strOrNull() ?: errEl.strOrNull()
    }

    private fun parseObj(raw: String): JsonObject? = json.parseObjectOrNull(raw)

    private fun readBoundedUtf8(
        stream: java.io.InputStream,
        maxBytes: Int = MAX_RESPONSE_BYTES,
        isCancelled: (() -> Boolean)? = null,
        abortedByHook: AtomicBoolean? = null,
    ): String {
        val out = ByteArrayOutputStream(8192)
        val buf = ByteArray(8192)
        var total = 0
        val limit = maxBytes + 1
        while (total < limit) {
            if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled, abortedByHook)) {
                throw RequestAbortedException()
            }
            val n = stream.read(buf, 0, minOf(buf.size, limit - total))
            if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled, abortedByHook)) {
                throw RequestAbortedException()
            }
            if (n <= 0) break
            total += n
            if (total > maxBytes) throw PayloadTooLargeException()
            out.write(buf, 0, n)
        }
        return out.toString(StandardCharsets.UTF_8.name())
    }

    private fun credentialDigest(eff: ResolvedConnection): String {
        val digest = MessageDigest.getInstance("SHA-256")
            .digest("${eff.apiKey}|${eff.cfClientId}|${eff.cfClientSecret}".toByteArray(StandardCharsets.UTF_8))
        return digest.take(8).joinToString("") { "%02x".format(it) }
    }

    private fun invalidEndpointResult(rawUrl: String): GatewayCallResult {
        val notConfigured = rawUrl.isBlank()
        val code = if (notConfigured) "MAGPIE_NOT_CONFIGURED" else "MAGPIE_INVALID_OR_INSECURE_URL"
        return GatewayCallResult(
            ok = false,
            status = if (notConfigured) 503 else 400,
            bodyJson = buildJsonObject {
                put("ok", false)
                put("error", code)
                put("code", code)
                put("message", "Configure a valid HTTPS (or LAN/Tailnet HTTP) Magpie Gateway URL.")
            }.toString(),
            errorCode = code,
        )
    }

    companion object {
        const val DASHBOARD_CACHE_TTL_MS = 8_000L
        const val DEFAULT_COALESCED_WAIT_TIMEOUT_MS = 7_500L
        private const val MAX_DASHBOARD_CACHE_ENTRIES = 8
        private const val MAX_RESPONSE_BYTES = 512 * 1024
        internal const val DISABLED_PLUGIN_BODY =
            """{"ok":false,"code":"MAGPIE_PLUGIN_DISABLED","error":"MAGPIE_PLUGIN_DISABLED","enabled":false,"message":"Magpie 云网关插件尚未启用，请先在「设置 -> Magpie 网关」开启。"}"""
        private val SAFE_MCP_SERVER_REGEX = Regex("^[A-Za-z0-9_-]{1,48}$")

        internal fun disabledPluginResult(): GatewayCallResult =
            GatewayCallResult(false, 403, DISABLED_PLUGIN_BODY, errorCode = "MAGPIE_PLUGIN_DISABLED")

        fun isMaskedApiKeyPlaceholder(rawKey: String, savedMasked: String = ""): Boolean =
            MagpieModelProbeSupport.isMaskedApiKeyPlaceholder(rawKey, savedMasked)

        fun validateEndpoint(rawUrl: String, hasCfAccess: Boolean = false): ValidatedEndpoint? =
            MagpieModelProbeSupport.validateEndpoint(rawUrl, hasCfAccess)
    }
}
