package dev.tanner.osmat.magpie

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
import java.util.concurrent.CompletableFuture
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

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
) {
    data class ResolvedConnection(
        val baseUrl: String,
        val apiKey: String,
        val cfClientId: String,
        val cfClientSecret: String,
        val pinnedAccount: String,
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
    )

    private class PayloadTooLargeException : Exception("Upstream response exceeded 512 KiB limit.")

    private data class CachedDashboard(val atMs: Long, val result: GatewayCallResult)

    private val dashboardCacheLock = Any()
    private val dashboardCache = LinkedHashMap<String, CachedDashboard>(16, 0.75f, true)
    private val dashboardInFlight = HashMap<String, CompletableFuture<GatewayCallResult>>()
    private var cacheGeneration = 0L

    fun clearDashboardCache() {
        synchronized(dashboardCacheLock) {
            dashboardCache.clear()
            dashboardInFlight.clear()
            cacheGeneration++
        }
    }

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
        val storedCredsMatchOrigin = currentOrigin.isNotEmpty() &&
            pluginCfg.credentialOrigin.isNotEmpty() &&
            pluginCfg.credentialOrigin == currentOrigin
        var apiKey = if (reusePrimaryEndpointOverride == true || !storedCredsMatchOrigin) "" else pluginCfg.apiKey.trim()
        if (apiKey.isEmpty() && effectiveReusePrimary && baseUrl.isNotEmpty() && primaryBase.isNotEmpty() &&
            HttpOriginGuard.isSameOrigin(baseUrl, primaryBase)
        ) {
            apiKey = primary.apiKey.trim()
        }
        if (apiKey.isEmpty() && reusePrimaryEndpointOverride == true && storedCredsMatchOrigin) {
            apiKey = pluginCfg.apiKey.trim()
        }
        return ResolvedConnection(
            baseUrl = baseUrl,
            apiKey = apiKey,
            cfClientId = if (storedCredsMatchOrigin) pluginCfg.cfClientId.trim() else "",
            cfClientSecret = if (storedCredsMatchOrigin) pluginCfg.cfClientSecret.trim() else "",
            pinnedAccount = pluginCfg.pinnedAccount.trim(),
        )
    }

    fun publicConfigJson(): JsonObject {
        val cfg = configStore.getMagpiePluginConfig()
        val eff = resolveEffectiveConnectionFromSnapshots(cfg, configStore.getGatewayConfig())
        return cfg.toPublicJson(eff.baseUrl, eff.apiKey, eff.cfClientId, eff.cfClientSecret.isNotBlank())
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
        val sameOriginWithPlugin = effPlugin != null && effPlugin.baseUrl.isNotBlank() &&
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
        val probeSpec = MagpieModelProbeSupport.resolveModelProbeSpec(conn.baseUrl, effectiveKey)
        val endpointUrl = "${validated.baseUrl}${probeSpec.path}"
        val res = executeRaw(validated, conn, "GET", probeSpec.path, null, probeSpec.extraHeaders, 8_000, probeSpec.omitBearerAuth)
        if (!res.ok) {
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
        val parsedList = MagpieModelProbeSupport.extractChatModelsArray(json, res.bodyJson)
        if (parsedList == null) {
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
        val rawOverride = baseUrlOverride?.trim()
        val targetBase = when (reusePrimaryEndpointOverride) {
            true -> eff.baseUrl
            false -> rawOverride ?: eff.baseUrl
            null -> rawOverride?.takeIf { it.isNotEmpty() } ?: eff.baseUrl
        }
        val sameOrigin = targetBase.isNotEmpty() && eff.baseUrl.isNotEmpty() &&
            HttpOriginGuard.isSameOrigin(targetBase, eff.baseUrl)
        val explicitKey = apiKeyOverride?.trim()?.takeIf {
            it.isNotEmpty() && !LoopbackHttpSupport.isMaskedSecretPlaceholder(it)
        }
        val explicitCfSecret = cfClientSecretOverride?.trim()?.takeIf {
            it.isNotEmpty() && !LoopbackHttpSupport.isMaskedSecretPlaceholder(it)
        }
        val conn = ResolvedConnection(
            baseUrl = targetBase,
            apiKey = when {
                clearApiKey -> ""
                explicitKey != null -> explicitKey
                sameOrigin -> eff.apiKey
                else -> ""
            },
            cfClientId = when {
                clearCfSecret -> ""
                else -> cfClientIdOverride?.trim()?.takeIf { it.isNotEmpty() } ?: if (sameOrigin) eff.cfClientId else ""
            },
            cfClientSecret = when {
                clearCfSecret -> ""
                explicitCfSecret != null -> explicitCfSecret
                sameOrigin -> eff.cfClientSecret
                else -> ""
            },
            pinnedAccount = eff.pinnedAccount,
        )
        val validated = validateEndpoint(conn.baseUrl, conn.cfClientId.isNotBlank() || conn.cfClientSecret.isNotBlank())
            ?: return invalidEndpointResult(conn.baseUrl)

        val results = runConcurrentCalls(
            mapOf(
                "hello" to Callable { executeRaw(validated, conn, "GET", "/api/hello", null, emptyMap(), 3_500) },
                "limit" to Callable { executeRaw(validated, conn, "GET", "/v1/magpie/limit", null, emptyMap(), 3_500) },
                "statusline" to Callable { executeRaw(validated, conn, "GET", "/v1/magpie/statusline?format=json", null, emptyMap(), 3_500, allowPlainText = true) },
                "models" to Callable {
                    executeRaw(
                        validated,
                        conn,
                        "GET",
                        "/v1/models",
                        null,
                        mapOf("X-Magpie-Prices" to "1", "X-Magpie-Drawers" to "1"),
                        3_500,
                    )
                },
            ),
            4_500L,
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
        val invalidResp = !reachable && listOf(hello, limit, statusline, models).any { it.errorCode == "MAGPIE_INVALID_RESPONSE" }
        val errCode = if (invalidResp) "MAGPIE_INVALID_RESPONSE" else if (!reachable) "MAGPIE_GATEWAY_UNREACHABLE" else null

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
                put(
                    "message",
                    if (invalidResp) "Magpie Gateway returned non-JSON response." else "无法连通该 Magpie 网关地址，请检查网络或鉴权。",
                )
            }
        }
        return GatewayCallResult(reachable, if (reachable) 200 else 502, out.toString(), heldKey, errorCode = errCode)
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
        var existingFuture: CompletableFuture<GatewayCallResult>? = null
        var ownedFuture: CompletableFuture<GatewayCallResult>? = null
        var startGen = 0L
        synchronized(dashboardCacheLock) {
            if (forceRefresh) {
                cacheGeneration++
                dashboardCache.remove(cacheKey)
                dashboardInFlight.clear()
            } else {
                val now = System.currentTimeMillis()
                val hit = dashboardCache[cacheKey]
                if (hit != null && now - hit.atMs < DASHBOARD_CACHE_TTL_MS) return hit.result
                if (hit != null) dashboardCache.remove(cacheKey)
                val pending = dashboardInFlight[cacheKey]
                if (pending != null) existingFuture = pending
            }
            if (existingFuture == null) {
                val created = CompletableFuture<GatewayCallResult>()
                dashboardInFlight[cacheKey] = created
                ownedFuture = created
                startGen = cacheGeneration
            }
        }
        existingFuture?.let { pending ->
            return runCatching { pending.get() }.getOrElse { fetchDashboardUncached(validated, eff, pluginCfg.enabled, normWin).first }
        }
        val future = ownedFuture!!
        return try {
            val (result, anyOk) = fetchDashboardUncached(validated, eff, pluginCfg.enabled, normWin)
            synchronized(dashboardCacheLock) {
                if (anyOk && cacheGeneration == startGen) {
                    dashboardCache[cacheKey] = CachedDashboard(System.currentTimeMillis(), result)
                    if (dashboardCache.size > MAX_DASHBOARD_CACHE_ENTRIES) {
                        dashboardCache.keys.firstOrNull()?.let { dashboardCache.remove(it) }
                    }
                }
                if (dashboardInFlight[cacheKey] === future) dashboardInFlight.remove(cacheKey)
            }
            future.complete(result)
            result
        } catch (t: Throwable) {
            synchronized(dashboardCacheLock) {
                if (dashboardInFlight[cacheKey] === future) dashboardInFlight.remove(cacheKey)
            }
            future.completeExceptionally(t)
            throw t
        }
    }

    private fun fetchDashboardUncached(
        validated: ValidatedEndpoint,
        eff: ResolvedConnection,
        enabled: Boolean,
        normWin: String,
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
            Callable { executeRaw(validated, eff, "GET", path, null, emptyMap(), 4_500, allowPlainText = name == "statusline") }
        }
        val resMap = runConcurrentCalls(tasks, 6_000L)
        return MagpiePayloadNormalizer.buildDashboardSnapshot(json, resMap, validated.baseUrl, enabled, normWin)
    }

    fun listMcpTools(server: String): GatewayCallResult {
        val clean = server.trim()
        if (!clean.matches(SAFE_MCP_SERVER_REGEX)) {
            return GatewayCallResult(false, 400, """{"ok":false,"server":"","tools":[],"error":"invalid_mcp_server"}""")
        }
        val requestId = "osmat_list_${System.currentTimeMillis()}"
        val rpcBody = buildJsonObject {
            put("jsonrpc", "2.0")
            put("id", requestId)
            put("method", "tools/list")
            put("params", buildJsonObject {})
        }.toString()
        val res = proxyJson(
            "POST",
            "/v1/magpie/mcp/$clean",
            rpcBody,
            extraHeaders = mapOf("Accept" to "application/json, text/event-stream"),
            timeoutMs = 10_000,
        )
        return MagpiePayloadNormalizer.normalizeMcpToolsResult(json, clean, res, requestId)
    }

    fun callMcpTool(server: String, tool: String, arguments: JsonElement = buildJsonObject {}): GatewayCallResult {
        val cleanServer = server.trim()
        val cleanTool = tool.trim()
        if (!cleanServer.matches(SAFE_MCP_SERVER_REGEX) || cleanTool.isEmpty()) {
            return GatewayCallResult(false, 400, """{"ok":false,"server":"","tool":"","contentText":"","error":"invalid_mcp_call"}""")
        }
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
        val res = proxyJson(
            "POST",
            "/v1/magpie/mcp/$cleanServer",
            rpcBody,
            extraHeaders = mapOf("Accept" to "application/json, text/event-stream"),
            timeoutMs = 15_000,
        )
        if (!res.ok) {
            return GatewayCallResult(
                false,
                res.status,
                buildJsonObject {
                    put("ok", false)
                    put("server", cleanServer)
                    put("tool", cleanTool)
                    put("contentText", "")
                    put("error", res.errorCode ?: "HTTP_${res.status}")
                }.toString(),
                errorCode = res.errorCode,
            )
        }
        val rpcObj = MagpiePayloadNormalizer.parseMcpRpcEnvelope(json, res.rawText.ifBlank { res.bodyJson }, requestId)
        return MagpiePayloadNormalizer.normalizeMcpCallResult(cleanServer, cleanTool, rpcObj, res.bodyJson)
    }

    fun proxyJson(
        method: String,
        upstreamPath: String,
        bodyJson: String? = null,
        extraHeaders: Map<String, String> = emptyMap(),
        timeoutMs: Int = 8_000,
        allowPlainText: Boolean = false,
    ): GatewayCallResult {
        val eff = resolveEffectiveConnection()
        val validated = validateEndpoint(eff.baseUrl, eff.cfClientId.isNotBlank() || eff.cfClientSecret.isNotBlank())
            ?: return invalidEndpointResult(eff.baseUrl)
        return executeRaw(validated, eff, method, upstreamPath, bodyJson, extraHeaders, timeoutMs, allowPlainText = allowPlainText)
    }

    private fun runConcurrentCalls(
        tasks: Map<String, Callable<GatewayCallResult>>,
        totalTimeoutMs: Long,
    ): Map<String, GatewayCallResult> {
        val futures = tasks.mapValues { (_, task) -> fanoutPool.submit(task) }
        val deadline = System.currentTimeMillis() + totalTimeoutMs
        val out = LinkedHashMap<String, GatewayCallResult>(tasks.size)
        for ((name, fut) in futures) {
            val remaining = (deadline - System.currentTimeMillis()).coerceAtLeast(0L)
            out[name] = try {
                if (remaining == 0L && !fut.isDone) {
                    fut.cancel(true)
                    GatewayCallResult(false, 504, """{"ok":false,"error":"TIMEOUT"}""", errorCode = "TIMEOUT")
                } else {
                    fut.get(remaining, TimeUnit.MILLISECONDS)
                }
            } catch (_: Exception) {
                fut.cancel(true)
                GatewayCallResult(false, 504, """{"ok":false,"error":"TIMEOUT"}""", errorCode = "TIMEOUT")
            }
        }
        return out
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
    ): GatewayCallResult {
        var conn: HttpURLConnection? = null
        var shouldDisconnect = false
        return try {
            val targetUrl = "${validated.baseUrl}${if (upstreamPath.startsWith("/")) upstreamPath else "/$upstreamPath"}"
            conn = (URI(targetUrl).toURL().openConnection() as HttpURLConnection).apply {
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
                if (bodyJson != null && method == "POST") {
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json; charset=utf-8")
                    outputStream.use { it.write(bodyJson.toByteArray(StandardCharsets.UTF_8)) }
                }
            }
            val code = LoopbackHttpSupport.readResponseCodeSafely(conn)
            if (code in 300..399) {
                shouldDisconnect = true
                return GatewayCallResult(
                    ok = false,
                    status = 502,
                    bodyJson = """{"ok":false,"error":"MAGPIE_REDIRECT_BLOCKED","message":"Upstream redirect blocked."}""",
                    errorCode = "MAGPIE_REDIRECT_BLOCKED",
                )
            }
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val rawText = stream?.use { readBoundedUtf8(it) }.orEmpty()
            val ok = code in 200..299
            if (ok) {
                val allowMcpSse = extraHeaders["Accept"]?.contains("text/event-stream", ignoreCase = true) == true
                MagpiePayloadNormalizer.validateSuccessBody(json, rawText, conn.contentType.orEmpty(), allowMcpSse, allowPlainText)
                    ?.let { return it }
                return GatewayCallResult(ok = true, status = code, bodyJson = rawText, rawText = rawText)
            }
            val errCode = extractErrorCode(rawText)
            val heldKey = code == 403 && errCode == "gateway_key_held"
            val normalizedBody = if (rawText.trim().startsWith("{") || rawText.trim().startsWith("[")) {
                rawText
            } else {
                buildJsonObject {
                    put("ok", false)
                    put("text", rawText.take(2_000))
                    put("error", errCode ?: "HTTP_$code")
                }.toString()
            }
            GatewayCallResult(ok = false, status = code, bodyJson = normalizedBody, heldKey = heldKey, errorCode = errCode, rawText = rawText)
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
            val (errCode, msg) = when (err) {
                is UnknownHostException -> "UPSTREAM_DNS_ERROR" to "无法解析模型网关域名（${err.message ?: validated.baseUrl}），请检查接口地址是否拼写正确。"
                is SocketTimeoutException -> "UPSTREAM_TIMEOUT" to "连接模型网关超时，请检查网络或代理设置。"
                is ConnectException -> "UPSTREAM_CONNECTION_REFUSED" to "无法连接到模型网关（${err.message ?: "连接被拒绝"}），请确认目标服务已启动。"
                else -> "MAGPIE_GATEWAY_UNREACHABLE" to (err.message ?: "Magpie gateway request failed")
            }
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
            // Only disconnect on error/redirect so HttpURLConnection reuses pooled TLS Keep-Alive sockets.
            if (shouldDisconnect) runCatching { conn?.disconnect() }
        }
    }

    private fun extractErrorCode(raw: String): String? {
        val obj = parseObj(raw) ?: return null
        val errEl = obj["error"]
        val nested = errEl.objOrNull()?.get("code").strOrNull()
        if (!nested.isNullOrBlank()) return nested
        return obj["code"].strOrNull() ?: errEl.strOrNull()
    }

    private fun parseObj(raw: String): JsonObject? = json.parseObjectOrNull(raw)

    private fun readBoundedUtf8(stream: java.io.InputStream, maxBytes: Int = MAX_RESPONSE_BYTES): String {
        val out = ByteArrayOutputStream(8192)
        val buf = ByteArray(8192)
        var total = 0
        val limit = maxBytes + 1
        while (total < limit) {
            val n = stream.read(buf, 0, minOf(buf.size, limit - total))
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
        private const val MAX_DASHBOARD_CACHE_ENTRIES = 8
        private const val MAX_RESPONSE_BYTES = 512 * 1024
        internal const val DISABLED_PLUGIN_BODY =
            """{"ok":false,"code":"MAGPIE_PLUGIN_DISABLED","error":"MAGPIE_PLUGIN_DISABLED","enabled":false,"message":"Magpie 云网关插件尚未启用，请先在「设置 -> Magpie 网关」开启。"}"""
        private val SAFE_MCP_SERVER_REGEX = Regex("^[A-Za-z0-9_-]{1,48}$")
        private val TRAILING_MODEL_PATH_REGEX =
            Regex("/(?:v1(?:/(?:models|chat/completions|responses|messages))?|v1beta(?:/models)?)$", RegexOption.IGNORE_CASE)
        private val fanoutPool = ThreadPoolExecutor(
            10, 10, 30L, TimeUnit.SECONDS, LinkedBlockingQueue(),
        ) { r ->
            Thread(r, "osmat-magpie-fanout").apply { isDaemon = true }
        }.apply { allowCoreThreadTimeOut(true) }

        internal fun disabledPluginResult(): GatewayCallResult =
            GatewayCallResult(false, 403, DISABLED_PLUGIN_BODY, errorCode = "MAGPIE_PLUGIN_DISABLED")

        fun isMaskedApiKeyPlaceholder(rawKey: String, savedMasked: String = ""): Boolean =
            MagpieModelProbeSupport.isMaskedApiKeyPlaceholder(rawKey, savedMasked)

        fun validateEndpoint(rawUrl: String, hasCfAccess: Boolean = false): ValidatedEndpoint? {
            val trimmed = rawUrl.trim()
            if (trimmed.isEmpty()) return null
            val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
            val scheme = uri.scheme?.lowercase() ?: return null
            if (scheme != "https" && scheme != "http") return null
            if (!uri.userInfo.isNullOrEmpty()) return null
            if (uri.port == 3430) return null
            val host = uri.host?.lowercase() ?: return null
            val isHttps = scheme == "https"
            if (hasCfAccess && !isHttps) return null
            if (!isHttps && !isLocalLanOrTailnetHost(host)) return null
            val portPart = if (uri.port > 0) ":${uri.port}" else ""
            val cleanPath = (uri.rawPath ?: "").trimEnd('/').replace(TRAILING_MODEL_PATH_REGEX, "").trimEnd('/')
            return ValidatedEndpoint("$scheme://$host$portPart$cleanPath", isHttps)
        }

        private fun isLocalLanOrTailnetHost(host: String): Boolean {
            val h = host.trim('[', ']').lowercase()
            if (h == "localhost" || h == "127.0.0.1" || h == "::1" || h.endsWith(".ts.net") || h.endsWith(".local")) {
                return true
            }
            val parts = h.split('.')
            if (parts.size != 4) return false
            val nums = parts.map { it.toIntOrNull() ?: return false }
            if (nums.any { it < 0 || it > 255 }) return false
            val a = nums[0]
            val b = nums[1]
            return a == 10 || a == 127 || (a == 192 && b == 168) || (a == 172 && b in 16..31) || (a == 100 && b in 64..127)
        }
    }
}
