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
                            ?: item["name"].strOrNull()?.trim()?.removePrefix("models/")?.takeIf { it.isNotEmpty() }
                            ?: continue
                        if (!isChatCapableModelId(id)) continue
                        val outMods = item["modalities"].objOrNull()?.get("output").arrOrNull()
                        if (outMods != null && outMods.isNotEmpty() && outMods.none { it.strOrNull() == "text" }) continue
                        if (item["id"].strOrNull()?.trim() == id) {
                            add(item)
                        } else {
                            add(buildJsonObject {
                                for ((k, v) in item) put(k, v)
                                put("id", id)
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

    fun formatModelProbeFailure(
        json: Json,
        endpointUrl: String,
        res: MagpieCloudGatewayClient.GatewayCallResult,
        secretToRedact: String,
    ): String {
        val code = res.errorCode.orEmpty()
        if (code == "UPSTREAM_DNS_ERROR" || code == "UPSTREAM_TIMEOUT" || code == "UPSTREAM_CONNECTION_REFUSED") {
            val parsed = json.parseObjectOrNull(res.bodyJson)
            return parsed?.get("message").strOrNull() ?: "无法连接模型网关。"
        }
        if (code == "MAGPIE_REDIRECT_BLOCKED") {
            return "模型网关返回了重定向响应，已出于安全原因拦截，请核对完整接口地址。"
        }
        val detail = extractSafeErrorDetail(json, res.rawText.ifBlank { res.bodyJson }, secretToRedact)
        return when (res.status) {
            401, 403 -> "模型网关鉴权失败 (HTTP ${res.status})${if (detail.isNotEmpty()) "：$detail" else ""}，请检查访问密钥 (API Key)。"
            404 -> "模型列表接口不存在 (HTTP 404)：$endpointUrl，请检查模型接口地址。"
            429 -> "模型网关请求受限 (HTTP 429)${if (detail.isNotEmpty()) "：$detail" else ""}，请稍后重试。"
            in 400..599 -> "模型网关返回错误 (HTTP ${res.status})${if (detail.isNotEmpty()) "：$detail" else ""}。"
            else -> if (detail.isNotEmpty()) "无法连接模型网关：$detail" else "无法连接模型网关（$endpointUrl）。"
        }
    }

    fun extractSafeErrorDetail(json: Json, raw: String, secretToRedact: String): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return ""
        val parsed = json.parseObjectOrNull(trimmed)
        val errEl = parsed?.get("error")
        val extracted = errEl.objOrNull()?.get("message").strOrNull()?.trim()
            ?: parsed?.get("message").strOrNull()?.trim()
            ?: errEl.strOrNull()?.trim()
            ?: trimmed.replace(Regex("<[^>]+>"), " ").replace(Regex("\\s+"), " ").trim()
        val redacted = if (secretToRedact.length >= 6) extracted.replace(secretToRedact, "***") else extracted
        return redacted.take(180)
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
