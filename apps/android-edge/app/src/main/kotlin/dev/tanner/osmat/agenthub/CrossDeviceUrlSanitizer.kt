package dev.tanner.osmat.agenthub

import dev.tanner.osmat.privilege.ShizukuStepExecutor
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import java.net.URI
import java.util.Locale

/**
 * Strict URL sanitizer, safe JSON accessors, and defensive CashierHardFence redactor
 * shared by [AndroidCrossDeviceBridge].
 *
 * Author: Tanner
 */
internal object CrossDeviceUrlSanitizer {

    data class SanitizedEndpoint(
        val url: String,
        val isTailnetOrPrivate: Boolean,
    )

    private val BLOCKED_THIRD_PARTY_HOSTS = setOf(
        "1kb.ren",
        "openuu.org",
        "iroh.network",
        "iroh.link",
        "iroh.computer",
        "n0.computer",
        "stun.l.google.com",
        "stun.cloudflare.com",
    )

    private val IPV4_OCTET_REGEX = Regex("^\\d{1,3}$")

    fun isBlockedThirdPartyHost(host: String): Boolean {
        val clean = host.lowercase(Locale.ROOT).trimEnd('.')
        return BLOCKED_THIRD_PARTY_HOSTS.any { blocked ->
            clean == blocked || clean.endsWith(".$blocked")
        }
    }

    /**
     * Strict Tailnet / RFC1918 / loopback host matcher using real IPv4 octet validation
     * (never `startsWith` string prefix matching that `100.evil.com` could spoof).
     */
    fun isTailnetOrPrivateHost(host: String): Boolean {
        val h = host.lowercase(Locale.ROOT).trim('[', ']').trimEnd('.')
        if (h.isEmpty()) return false
        if (h == "localhost" || h == "::1" || h.endsWith(".ts.net") || h.endsWith(".local")) {
            return true
        }
        val parts = h.split('.')
        if (parts.size != 4) return false
        val octets = IntArray(4)
        for (i in 0 until 4) {
            if (!IPV4_OCTET_REGEX.matches(parts[i])) return false
            val v = parts[i].toIntOrNull() ?: return false
            if (v !in 0..255) return false
            octets[i] = v
        }
        val a = octets[0]
        val b = octets[1]
        return a == 10 ||
            a == 127 ||
            (a == 192 && b == 168) ||
            (a == 172 && b in 16..31) ||
            (a == 100 && b in 64..127)
    }

    /**
     * Validates and normalizes a Remote Control coordination or relay URL:
     * - Strips credentials (`userInfo`), query parameters, and fragment (`#hash`).
     * - Blocks public third-party relay/STUN domains (`openuu.org`, `1kb.ren`, `iroh.*`, etc.).
     * - Enforces `https` (or `wss` for relays) on public hosts; cleartext `http`/`ws` allowed
     *   strictly on verified Tailnet/private/loopback hosts.
     */
    fun sanitizeUrl(raw: String?, isRelay: Boolean): SanitizedEndpoint? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        if (trimmed.any { it.code < 0x20 || it.code == 0x7F }) return null
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
        val rawHost = uri.host ?: return null
        val normalizedHost = rawHost.lowercase(Locale.ROOT).trim('[', ']').trimEnd('.')
        if (normalizedHost.isEmpty() || normalizedHost.any { it.isWhitespace() }) return null
        if (isBlockedThirdPartyHost(normalizedHost)) return null

        val isPrivate = isTailnetOrPrivateHost(normalizedHost)
        val schemeAllowed = when {
            isRelay && isPrivate -> scheme == "https" || scheme == "http" || scheme == "wss" || scheme == "ws"
            isRelay && !isPrivate -> scheme == "https" || scheme == "wss"
            !isRelay && isPrivate -> scheme == "https" || scheme == "http"
            else -> scheme == "https"
        }
        if (!schemeAllowed) return null

        val port = uri.port
        if (port < -1 || port > 65535) return null
        val cleanPath = (uri.rawPath ?: "").trimEnd('/')
        val hostPart = if (':' in normalizedHost) "[$normalizedHost]" else normalizedHost
        val portPart = if (port in 1..65535) ":$port" else ""
        val sanitized = "$scheme://$hostPart$portPart$cleanPath"
        return SanitizedEndpoint(url = sanitized, isTailnetOrPrivate = isPrivate)
    }

    /**
     * Defensively enforces `CashierHardFence` redaction on any observation response:
     * strips all screenshot fields and redacts `screen` elements & visible text.
     */
    fun redactIfFenceBlocked(raw: JsonObject): JsonObject {
        val blocked = raw["fenceBlocked"].asBooleanOrNull() == true ||
            raw["code"].asStringOrNull() == "CASHIER_HARD_FENCE_BLOCKED"
        if (!blocked) return raw

        val rawScreen = raw["screen"].asJsonObjectOrNull()
        val activePkg = raw["activePackage"].asStringOrNull()
            ?: rawScreen?.get("packageName").asStringOrNull()
            ?: rawScreen?.get("package").asStringOrNull()
            ?: ""
        val reason = raw["fenceReason"].asStringOrNull()
            ?: raw["reasonCode"].asStringOrNull()
            ?: "CASHIER_FENCE"

        val redactedScreen = buildJsonObject {
            if (activePkg.isNotBlank()) {
                put("package", activePkg)
                put("packageName", activePkg)
            }
            rawScreen?.get("width").asIntOrNull()?.let { put("width", it) }
            rawScreen?.get("height").asIntOrNull()?.let { put("height", it) }
            rawScreen?.get("displayId").asIntOrNull()?.let { put("displayId", it) }
            rawScreen?.get("mode").asStringOrNull()?.let { put("mode", it) }
            rawScreen?.get("hasPasswordNode").asBooleanOrNull()?.let { put("hasPasswordNode", it) }
            put("totalElements", 0)
            put("elements", JsonArray(emptyList()))
            put("textPreview", ShizukuStepExecutor.REDACTED_FENCE_PREVIEW)
            put("redacted", true)
        }

        return buildJsonObject {
            put("ok", false)
            put("code", "CASHIER_HARD_FENCE_BLOCKED")
            raw["armed"].asBooleanOrNull()?.let { put("armed", it) }
            put("recoverable", false)
            put("fenceBlocked", true)
            put("fenceReason", reason)
            put("reasonCode", reason)
            put("activePackage", activePkg)
            raw["matchedSignal"].asStringOrNull()?.let { put("matchedSignal", it) }
            put("requiresMainScreenHandoff", true)
            raw["detail"].asStringOrNull()?.let { put("detail", it) }
            put("screen", redactedScreen)
        }
    }
}

internal fun JsonElement?.asJsonObjectOrNull(): JsonObject? = this as? JsonObject
internal fun JsonElement?.asJsonArrayOrNull(): JsonArray? = this as? JsonArray
internal fun JsonElement?.asStringOrNull(): String? = (this as? JsonPrimitive)?.contentOrNull
internal fun JsonElement?.asBooleanOrNull(): Boolean? = (this as? JsonPrimitive)?.booleanOrNull
internal fun JsonElement?.asIntOrNull(): Int? = (this as? JsonPrimitive)?.intOrNull
