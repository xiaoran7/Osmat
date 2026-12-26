package dev.tanner.osmat.magpie

import dev.tanner.osmat.keepalive.LoopbackHttpSupport
import dev.tanner.osmat.keepalive.arrOrNull
import dev.tanner.osmat.keepalive.objOrNull
import dev.tanner.osmat.keepalive.parseObjectOrNull
import dev.tanner.osmat.keepalive.strOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import java.net.URI

/**
 * Pure model-probe normalization & safe error formatting helpers for [MagpieCloudGatewayClient].
 * Author: Tanner
 */
internal object MagpieModelProbeSupport {
    private val URL_QUERY_SECRET_REGEX =
        Regex("""([?&](?:auth|token|osmat_token|api_key|key|password|secret)=)[^&\s)'"]+""", RegexOption.IGNORE_CASE)
    private val URL_USERINFO_SECRET_REGEX =
        Regex("""(https?://|wss?://)[^@\s/]+@""", RegexOption.IGNORE_CASE)
    private val BEARER_TOKEN_REGEX =
        Regex("""\b(Bearer[ \t]+)[^\s'",;)}\]]+""", RegexOption.IGNORE_CASE)
    private val CF_ACCESS_SECRET_HEADER_REGEX =
        Regex("""(CF-Access-Client-Secret["']?\s*[:=]\s*["']?)[^\s,;'"}\]]+""", RegexOption.IGNORE_CASE)
    private val MODELS_PREFIX_REGEX = Regex("^models/", RegexOption.IGNORE_CASE)

    data class ModelProbeSpec(
        val path: String,
        val extraHeaders: Map<String, String>,
        val omitBearerAuth: Boolean,
    )

    fun isNativeGeminiProbeEndpoint(rawBaseUrl: String): Boolean {
        val trimmed = rawBaseUrl.trim()
        if (trimmed.isEmpty()) return false
        val uri = runCatching { URI(trimmed) }.getOrNull()
        val host = uri?.host?.lowercase().orEmpty()
        val path = (uri?.path ?: trimmed.substringBefore('?').substringBefore('#')).trimEnd('/').lowercase()
        if (path.endsWith("/openai") || path.contains("/openai/")) return false
        return host == "generativelanguage.googleapis.com" ||
            path.endsWith("/v1beta") ||
            path.endsWith("/v1beta/models")
    }

    fun isBareOpenAiProbeEndpoint(rawBaseUrl: String): Boolean {
        val trimmed = rawBaseUrl.trim()
        if (trimmed.isEmpty()) return false
        val uri = runCatching { URI(trimmed) }.getOrNull()
        val path = (uri?.path ?: trimmed.substringBefore('?').substringBefore('#')).trimEnd('/').lowercase()
        return path.endsWith("/openai")
    }

    fun resolveModelProbeSpec(rawBaseUrl: String, apiKey: String): ModelProbeSpec {
        val trimmedKey = apiKey.trim()
        if (isNativeGeminiProbeEndpoint(rawBaseUrl)) {
            val headers = LinkedHashMap<String, String>().apply {
                if (trimmedKey.isNotEmpty()) put("x-goog-api-key", trimmedKey)
            }
            return ModelProbeSpec(
                path = "/v1beta/models",
                extraHeaders = headers,
                omitBearerAuth = true,
            )
        }
        val path = if (isBareOpenAiProbeEndpoint(rawBaseUrl)) "/models" else "/v1/models"
        val headers = LinkedHashMap<String, String>().apply {
            put("X-Magpie-Prices", "1")
            put("X-Magpie-Drawers", "1")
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

    private fun redactSecrets(raw: String, vararg secrets: String): String {
        var redacted = raw
            .replace(URL_QUERY_SECRET_REGEX, "$1***")
            .replace(URL_USERINFO_SECRET_REGEX, "$1***@")
            .replace(BEARER_TOKEN_REGEX, "$1***")
            .replace(CF_ACCESS_SECRET_HEADER_REGEX, "$1***")
        for (secret in secrets) {
            val trimmed = secret.trim()
            if (trimmed.length >= 6) {
                redacted = redacted.replace(trimmed, "***")
            }
        }
        return redacted
    }

    fun formatModelProbeFailure(
        json: Json,
        endpointUrl: String,
        res: MagpieCloudGatewayClient.GatewayCallResult,
        secretToRedact: String,
        cfClientSecretToRedact: String = "",
    ): String {
        val safeEndpointUrl = redactSecrets(endpointUrl, secretToRedact, cfClientSecretToRedact)
        val code = res.errorCode.orEmpty()
        if (code == "UPSTREAM_DNS_ERROR" || code == "UPSTREAM_TIMEOUT" || code == "UPSTREAM_CONNECTION_REFUSED") {
            val parsed = json.parseObjectOrNull(res.bodyJson)
            val msg = parsed?.get("message").strOrNull() ?: "无法连接模型网关。"
            return redactSecrets(msg, secretToRedact, cfClientSecretToRedact)
        }
        if (code == "MAGPIE_REDIRECT_BLOCKED") {
            return "模型网关返回了重定向响应，已出于安全原因拦截，请核对完整接口地址。"
        }
        val detail = extractSafeErrorDetail(json, res.rawText.ifBlank { res.bodyJson }, secretToRedact, cfClientSecretToRedact)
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
    ): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return ""
        val parsed = json.parseObjectOrNull(trimmed)
        val errEl = parsed?.get("error")
        val extracted = errEl.objOrNull()?.get("message").strOrNull()?.trim()
            ?: parsed?.get("message").strOrNull()?.trim()
            ?: errEl.strOrNull()?.trim()
            ?: trimmed.replace(Regex("<[^>]+>"), " ").replace(Regex("\\s+"), " ").trim()
        return redactSecrets(extracted, secretToRedact, cfClientSecretToRedact).take(180)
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
