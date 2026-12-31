package dev.tanner.osmat.magpie

import dev.tanner.osmat.keepalive.HttpOriginGuard
import dev.tanner.osmat.keepalive.LoopbackHttpSupport
import dev.tanner.osmat.keepalive.PhoneWireKeyPool
import dev.tanner.osmat.keepalive.arrOrNull
import dev.tanner.osmat.keepalive.objOrNull
import dev.tanner.osmat.keepalive.parseObjectOrNull
import dev.tanner.osmat.keepalive.strOrNull
import dev.tanner.osmat.security.AndroidKeyPoolRuntime
import dev.tanner.osmat.security.ApiKeyFailureInfo
import dev.tanner.osmat.security.GatewayModelProfiles
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import java.net.URI
import java.net.URLEncoder
import java.nio.charset.StandardCharsets

/**
 * Pure model-probe normalization & safe error formatting helpers for [MagpieCloudGatewayClient].
 * Author: Tanner
 */
internal object MagpieModelProbeSupport {
    internal const val DEFAULT_MODEL_PROBE_TIMEOUT_MS = 8_000L
    internal const val GEMINI_PAGE_SIZE = 100
    internal const val GEMINI_MAX_PAGES = 10
    internal const val ORIGIN_CHANGED_MESSAGE = "Confirm the new gateway in Magpie settings."
    internal const val ORIGIN_CHANGED_BODY =
        """{"ok":false,"code":"MAGPIE_ORIGIN_CHANGED","error":"MAGPIE_ORIGIN_CHANGED","message":"Confirm the new gateway in Magpie settings."}"""

    internal fun originChangedBody(message: String = ORIGIN_CHANGED_MESSAGE): String = buildJsonObject {
        put("ok", false)
        put("code", "MAGPIE_ORIGIN_CHANGED")
        put("error", "MAGPIE_ORIGIN_CHANGED")
        put("message", message)
    }.toString()

    internal fun originChangedResult(message: String = ORIGIN_CHANGED_MESSAGE): MagpieCloudGatewayClient.GatewayCallResult =
        MagpieCloudGatewayClient.GatewayCallResult(
            ok = false,
            status = 409,
            bodyJson = if (message == ORIGIN_CHANGED_MESSAGE) ORIGIN_CHANGED_BODY else originChangedBody(message),
            errorCode = "MAGPIE_ORIGIN_CHANGED",
        )

    private val MODELS_PREFIX_REGEX = Regex("^models/", RegexOption.IGNORE_CASE)
    private val GEMINI_GENERATE_PATH_REGEX =
        Regex("(?:/v1beta)?/models/[^/]+:(?:streamGenerateContent|generateContent)$", RegexOption.IGNORE_CASE)
    private val TRAILING_ENDPOINT_SUFFIX_REGEX =
        Regex("/(?:models|chat/completions|responses|messages)$", RegexOption.IGNORE_CASE)
    private val VERSIONED_NON_V1_PATH_REGEX =
        Regex("/v(?:[2-9]|[1-9]\\d+)$", RegexOption.IGNORE_CASE)

    data class ModelProbeSpec(
        val path: String,
        val extraHeaders: Map<String, String>,
        val omitBearerAuth: Boolean,
        val geminiPaginated: Boolean = false,
    )

    sealed interface ModelProbePagesOutcome {
        data class Success(val models: JsonArray) : ModelProbePagesOutcome
        data class UpstreamError(val result: MagpieCloudGatewayClient.GatewayCallResult) : ModelProbePagesOutcome
        data object InvalidPayload : ModelProbePagesOutcome
    }

    data class ProbeKeyPlan(
        val candidates: List<String>,
        val scopeKey: String?,
    )

    data class ProbeFailoverOutcome(
        val outcome: ModelProbePagesOutcome,
        val endpointUrl: String,
    )

    fun resolveProbeKeyPlan(
        primary: SecureConfigStore.StandaloneGatewayConfig,
        effPlugin: MagpieCloudGatewayClient.ResolvedConnection?,
        targetBase: String,
        sameOriginWithPrimary: Boolean,
        sameOriginWithPlugin: Boolean,
        rawKeyOverride: String,
        clearApiKey: Boolean,
        profileId: String?,
        runtime: AndroidKeyPoolRuntime = AndroidKeyPoolRuntime.default,
    ): ProbeKeyPlan {
        val savedMasked = primary.toPublicJson()["apiKeyMasked"].strOrNull().orEmpty()
        val hasExplicitKey = rawKeyOverride.isNotEmpty() && !isMaskedApiKeyPlaceholder(rawKeyOverride, savedMasked)
        if (hasExplicitKey) return ProbeKeyPlan(listOf(rawKeyOverride), null)
        if (clearApiKey) return ProbeKeyPlan(listOf(""), null)
        val profilePool = GatewayModelProfiles.resolveProfileApiKeyPoolForProbe(primary.modelProfiles, profileId, targetBase)
        if (profilePool != null) {
            if (profilePool.isEmpty()) return ProbeKeyPlan(listOf(""), null)
            val scopeKey = AndroidKeyPoolRuntime.buildScopeKey(profileId, targetBase)
            return ProbeKeyPlan(runtime.selectCandidateKeys(scopeKey, profilePool), scopeKey)
        }
        if (sameOriginWithPrimary) {
            val primaryPool = AndroidKeyPoolRuntime.enabledKeysFromConfig(primary)
            if (primaryPool.isNotEmpty()) {
                val scopeKey = AndroidKeyPoolRuntime.buildScopeKey(primary.activeModelProfileId, targetBase)
                return ProbeKeyPlan(runtime.selectCandidateKeys(scopeKey, primaryPool), scopeKey)
            }
        }
        if (sameOriginWithPlugin && effPlugin != null) {
            return ProbeKeyPlan(listOf(effPlugin.apiKey), null)
        }
        return ProbeKeyPlan(listOf(""), null)
    }

    fun collectProbeModelsWithFailover(
        json: Json,
        validatedBaseUrl: String,
        targetBase: String,
        keyPlan: ProbeKeyPlan,
        includeMagpieHeaders: Boolean,
        runtime: AndroidKeyPoolRuntime = AndroidKeyPoolRuntime.default,
        fetchPage: (apiKey: String, spec: ModelProbeSpec, pagePath: String, pageTimeoutMs: Int) -> MagpieCloudGatewayClient.GatewayCallResult,
    ): ProbeFailoverOutcome {
        val candidates = keyPlan.candidates.ifEmpty { listOf("") }
        var lastOutcome: ModelProbePagesOutcome = ModelProbePagesOutcome.InvalidPayload
        var lastEndpointUrl = validatedBaseUrl
        for (idx in candidates.indices) {
            val candidateKey = candidates[idx]
            val probeSpec = resolveModelProbeSpec(targetBase, candidateKey, includeMagpieHeaders)
            lastEndpointUrl = "$validatedBaseUrl${probeSpec.path}"
            val outcome = collectProbeModels(json, probeSpec) { pagePath, pageTimeoutMs ->
                fetchPage(candidateKey, probeSpec, pagePath, pageTimeoutMs)
            }
            if (outcome is ModelProbePagesOutcome.UpstreamError) {
                val status = outcome.result.status
                if (status == 401 || status == 429) {
                    if (keyPlan.scopeKey != null && candidateKey.isNotBlank()) {
                        val rawErr = outcome.result.rawText.ifBlank { outcome.result.bodyJson }
                        runtime.recordKeyFailure(
                            keyPlan.scopeKey,
                            candidateKey,
                            ApiKeyFailureInfo(
                                apiKey = candidateKey,
                                statusCode = status,
                                quotaExhausted = status == 429 && PhoneWireKeyPool.isQuotaExhausted(rawErr),
                            ),
                        )
                    }
                    if (idx + 1 < candidates.size) continue
                }
            }
            lastOutcome = outcome
            break
        }
        return ProbeFailoverOutcome(lastOutcome, lastEndpointUrl)
    }

    fun isNativeGeminiProbeEndpoint(rawBaseUrl: String): Boolean {
        val trimmed = rawBaseUrl.trim()
        if (trimmed.isEmpty()) return false
        val uri = runCatching { URI(trimmed) }.getOrNull()
        val host = uri?.host?.lowercase().orEmpty()
        val path = (uri?.path ?: trimmed.substringBefore('?').substringBefore('#')).trimEnd('/').lowercase()
        if (path.endsWith("/openai") || path.contains("/openai/")) return false
        return host == "generativelanguage.googleapis.com" ||
            path.endsWith("/v1beta") ||
            path.endsWith("/v1beta/models") ||
            GEMINI_GENERATE_PATH_REGEX.containsMatchIn(path)
    }

    fun isBareOpenAiProbeEndpoint(rawBaseUrl: String): Boolean {
        val trimmed = rawBaseUrl.trim()
        if (trimmed.isEmpty()) return false
        val uri = runCatching { URI(trimmed) }.getOrNull()
        val path = (uri?.path ?: trimmed.substringBefore('?').substringBefore('#'))
            .trimEnd('/')
            .replace(TRAILING_ENDPOINT_SUFFIX_REGEX, "")
            .trimEnd('/')
            .lowercase()
        return path.endsWith("/openai") || VERSIONED_NON_V1_PATH_REGEX.containsMatchIn(path)
    }

    fun buildGeminiModelProbePagePath(pageToken: String? = null): String {
        val token = pageToken?.trim().orEmpty()
        if (token.isEmpty()) return "/v1beta/models?pageSize=$GEMINI_PAGE_SIZE"
        val encoded = URLEncoder.encode(token, StandardCharsets.UTF_8.name())
        return "/v1beta/models?pageSize=$GEMINI_PAGE_SIZE&pageToken=$encoded"
    }

    fun extractNextPageToken(json: Json, rawJson: String): String? =
        json.parseObjectOrNull(rawJson)?.get("nextPageToken").strOrNull()?.trim()?.takeIf { it.isNotEmpty() }

    fun collectProbeModels(
        json: Json,
        probeSpec: ModelProbeSpec,
        timeoutBudgetMs: Long = DEFAULT_MODEL_PROBE_TIMEOUT_MS,
        nowMs: () -> Long = { System.nanoTime() / 1_000_000L },
        fetchPage: (path: String, timeoutMs: Int) -> MagpieCloudGatewayClient.GatewayCallResult,
    ): ModelProbePagesOutcome {
        val maxPages = if (probeSpec.geminiPaginated) GEMINI_MAX_PAGES else 1
        val deadlineMs = nowMs() + timeoutBudgetMs
        val seenTokens = HashSet<String>()
        val seenModelIds = HashSet<String>()
        val collected = ArrayList<JsonElement>()
        var nextPath = probeSpec.path
        for (page in 1..maxPages) {
            val remainingMs = if (page == 1) timeoutBudgetMs else deadlineMs - nowMs()
            if (page > 1 && remainingMs <= 0L) break
            val pageTimeoutMs = remainingMs.coerceIn(1L, Int.MAX_VALUE.toLong()).toInt()
            val res = fetchPage(nextPath, pageTimeoutMs)
            if (!res.ok) return ModelProbePagesOutcome.UpstreamError(res)
            val pageModels = extractChatModelsArray(json, res.bodyJson) ?: return ModelProbePagesOutcome.InvalidPayload
            for (item in pageModels) {
                val id = item.objOrNull()?.get("id").strOrNull()?.trim().orEmpty()
                if (id.isNotEmpty() && !seenModelIds.add(id)) continue
                collected.add(item)
            }
            if (!probeSpec.geminiPaginated) break
            val nextToken = extractNextPageToken(json, res.bodyJson) ?: break
            if (!seenTokens.add(nextToken)) break
            nextPath = buildGeminiModelProbePagePath(nextToken)
        }
        return ModelProbePagesOutcome.Success(JsonArray(collected))
    }

    fun resolveModelProbeSpec(
        rawBaseUrl: String,
        apiKey: String,
        includeMagpieHeaders: Boolean = false,
    ): ModelProbeSpec {
        val trimmedKey = apiKey.trim()
        if (isNativeGeminiProbeEndpoint(rawBaseUrl)) {
            val headers = LinkedHashMap<String, String>().apply {
                if (trimmedKey.isNotEmpty()) put("x-goog-api-key", trimmedKey)
            }
            return ModelProbeSpec(
                path = buildGeminiModelProbePagePath(),
                extraHeaders = headers,
                omitBearerAuth = true,
                geminiPaginated = true,
            )
        }
        val path = if (isBareOpenAiProbeEndpoint(rawBaseUrl)) "/models" else "/v1/models"
        val headers = LinkedHashMap<String, String>().apply {
            if (includeMagpieHeaders) {
                put("X-Magpie-Prices", "1")
                put("X-Magpie-Drawers", "1")
            }
            if (trimmedKey.isNotEmpty()) {
                put("x-api-key", trimmedKey)
                put("anthropic-version", "2023-06-01")
            }
        }
        return ModelProbeSpec(
            path = path,
            extraHeaders = headers,
            omitBearerAuth = false,
        )
    }

    fun isMaskedApiKeyPlaceholder(rawKey: String, savedMasked: String = ""): Boolean =
        LoopbackHttpSupport.isMaskedSecretPlaceholder(rawKey, savedMasked)

    fun resolveProbeConnection(
        eff: MagpieCloudGatewayClient.ResolvedConnection,
        baseUrlOverride: String? = null,
        apiKeyOverride: String? = null,
        cfClientIdOverride: String? = null,
        cfClientSecretOverride: String? = null,
        clearApiKey: Boolean = false,
        clearCfSecret: Boolean = false,
        reusePrimaryEndpointOverride: Boolean? = null,
    ): MagpieCloudGatewayClient.ResolvedConnection {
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
        val resolvedCfClientId = when {
            clearCfSecret -> ""
            cfClientIdOverride != null -> cfClientIdOverride.trim()
            sameOrigin -> eff.cfClientId
            else -> ""
        }
        val rawCfSecretOverride = cfClientSecretOverride?.trim()
        val resolvedCfSecret = when {
            clearCfSecret || resolvedCfClientId.isBlank() -> ""
            rawCfSecretOverride == null -> if (sameOrigin) eff.cfClientSecret else ""
            rawCfSecretOverride.isEmpty() -> ""
            LoopbackHttpSupport.isMaskedSecretPlaceholder(rawCfSecretOverride) ->
                if (sameOrigin) eff.cfClientSecret else ""
            else -> rawCfSecretOverride
        }
        return MagpieCloudGatewayClient.ResolvedConnection(
            baseUrl = targetBase,
            apiKey = when {
                clearApiKey -> ""
                explicitKey != null -> explicitKey
                sameOrigin -> eff.apiKey
                else -> ""
            },
            cfClientId = resolvedCfClientId,
            cfClientSecret = resolvedCfSecret,
            pinnedAccount = if (sameOrigin) eff.pinnedAccount else "",
        )
    }

    fun extractChatModelsArray(json: Json, rawJson: String): JsonArray? {
        val el = runCatching { json.parseToJsonElement(rawJson.trim()) }.getOrNull() ?: return null
        val rawArr = when (el) {
            is JsonArray -> el
            is JsonObject -> (el["data"] ?: el["models"]) as? JsonArray
            else -> null
        } ?: return null
        return buildJsonArray {
            for (item in rawArr) {
                when (item) {
                    is JsonPrimitive -> {
                        val id = item.contentOrNull?.trim().orEmpty()
                        if (id.isNotEmpty() && isChatCapableModelId(id)) {
                            add(buildJsonObject { put("id", id) })
                        }
                    }
                    is JsonObject -> {
                        val id = item["id"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                            ?: item["model"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                            ?: item["name"].strOrNull()?.trim()?.replaceFirst(MODELS_PREFIX_REGEX, "")?.takeIf { it.isNotEmpty() }
                            ?: continue
                        if (!isChatCapableModelId(id)) continue
                        val genMethods = item["supportedGenerationMethods"].arrOrNull()
                        if (genMethods != null && genMethods.isNotEmpty() &&
                            genMethods.none { it.strOrNull()?.contains("generateContent", ignoreCase = true) == true }
                        ) continue
                        val outMods = item["modalities"].objOrNull()?.get("output").arrOrNull()
                            ?: item["architecture"].objOrNull()?.get("output_modalities").arrOrNull()
                        if (outMods != null && outMods.isNotEmpty() && outMods.none { it.strOrNull() == "text" }) continue
                        val displayName = if ("display_name" !in item) {
                            (item["displayName"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
                        } else {
                            null
                        }
                        val ownedBy = if ("owned_by" !in item) {
                            (item["provider"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
                        } else {
                            null
                        }
                        if (item["id"].strOrNull()?.trim() == id && displayName == null && ownedBy == null) {
                            add(item)
                        } else {
                            add(buildJsonObject {
                                for ((k, v) in item) put(k, v)
                                put("id", id)
                                if (displayName != null) put("display_name", displayName)
                                if (ownedBy != null) put("owned_by", ownedBy)
                            })
                        }
                    }
                    else -> Unit
                }
            }
        }
    }

    fun isChatCapableModelId(id: String): Boolean {
        val lower = id.lowercase()
        return !lower.contains("embedding") &&
            !lower.contains("rerank") &&
            !lower.contains("whisper") &&
            !lower.contains("moderation") &&
            !lower.startsWith("tts-")
    }

    private fun redactSecrets(raw: String, secrets: List<String>): String =
        MagpieErrorRedactionSupport.redactText(raw, secrets)

    fun formatModelProbeFailure(
        json: Json,
        endpointUrl: String,
        res: MagpieCloudGatewayClient.GatewayCallResult,
        secretToRedact: String,
        cfClientSecretToRedact: String = "",
        extraSecrets: List<String> = emptyList(),
    ): String {
        val allSecrets = ArrayList<String>(extraSecrets.size + 2).apply {
            add(secretToRedact)
            add(cfClientSecretToRedact)
            addAll(extraSecrets)
        }
        val safeEndpointUrl = redactSecrets(endpointUrl, allSecrets)
        val code = res.errorCode.orEmpty()
        if (code == "UPSTREAM_DNS_ERROR" || code == "UPSTREAM_TIMEOUT" || code == "UPSTREAM_CONNECTION_REFUSED") {
            val parsed = json.parseObjectOrNull(res.bodyJson)
            val msg = parsed?.get("message").strOrNull() ?: "无法连接模型网关。"
            return redactSecrets(msg, allSecrets)
        }
        if (code == "MAGPIE_REDIRECT_BLOCKED") {
            return "模型网关返回了重定向响应，已出于安全原因拦截，请核对完整接口地址。"
        }
        val detail = extractSafeErrorDetail(json, res.rawText.ifBlank { res.bodyJson }, secretToRedact, cfClientSecretToRedact, extraSecrets)
        return when (res.status) {
            401, 403 -> "模型网关鉴权失败 (HTTP ${res.status})${if (detail.isNotEmpty()) "：$detail" else ""}，请检查访问密钥 (API Key)。"
            404 -> "模型列表接口不存在 (HTTP 404)：$safeEndpointUrl，请检查模型接口地址。"
            429 -> "模型网关请求受限 (HTTP 429)${if (detail.isNotEmpty()) "：$detail" else ""}，请稍后重试。"
            in 400..599 -> "模型网关返回错误 (HTTP ${res.status})${if (detail.isNotEmpty()) "：$detail" else ""}。"
            else -> if (detail.isNotEmpty()) "无法连接模型网关：$detail" else "无法连接模型网关（$safeEndpointUrl）。"
        }
    }

    fun extractSafeErrorDetail(
        json: Json,
        raw: String,
        secretToRedact: String,
        cfClientSecretToRedact: String = "",
        extraSecrets: List<String> = emptyList(),
    ): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return ""
        val parsed = json.parseObjectOrNull(trimmed)
        val errEl = parsed?.get("error")
        val extracted = errEl.objOrNull()?.get("message").strOrNull()?.trim()
            ?: parsed?.get("message").strOrNull()?.trim()
            ?: errEl.strOrNull()?.trim()
            ?: trimmed.replace(Regex("<[^>]+>"), " ").replace(Regex("\\s+"), " ").trim()
        val allSecrets = ArrayList<String>(extraSecrets.size + 2).apply {
            add(secretToRedact)
            add(cfClientSecretToRedact)
            addAll(extraSecrets)
        }
        return redactSecrets(extracted, allSecrets).take(180)
    }

    private val TRAILING_MODEL_PATH_REGEX =
        Regex("/(?:v1(?:/(?:models|chat/completions|responses|messages))?|v1beta(?:/models)?)$", RegexOption.IGNORE_CASE)

    fun validateEndpoint(rawUrl: String, hasCfAccess: Boolean = false): MagpieCloudGatewayClient.ValidatedEndpoint? {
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
        val cleanPath = (uri.rawPath ?: "")
            .trimEnd('/')
            .replace(GEMINI_GENERATE_PATH_REGEX, "")
            .replace(TRAILING_MODEL_PATH_REGEX, "")
            .replace(TRAILING_ENDPOINT_SUFFIX_REGEX, "")
            .trimEnd('/')
        return MagpieCloudGatewayClient.ValidatedEndpoint("$scheme://$host$portPart$cleanPath", isHttps)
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

    fun describeInvalidEndpoint(rawUrl: String): String {
        val uri = runCatching { URI(rawUrl.trim()) }.getOrNull()
        if (uri?.port == 3430) return "禁止连接 Magpie :3430 控制面端口，请填写推理网关地址。"
        if (uri?.scheme?.equals("http", ignoreCase = true) == true) {
            return "公网模型接口必须使用 https://（仅本机、局域网或 Tailnet 允许 http://）。"
        }
        return "模型接口地址格式无效，请输入完整的 https:// 接口地址。"
    }
}
