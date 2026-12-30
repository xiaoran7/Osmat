package dev.tanner.osmat.keepalive

import dev.tanner.osmat.dovet.DovetGatewayClient
import dev.tanner.osmat.dovet.DovetGuards
import dev.tanner.osmat.dovet.DovetHttpTransport
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.File
import java.io.OutputStream
import java.net.URLEncoder
import java.nio.charset.StandardCharsets

/**
 * Android Loopback Dispatcher for unified Dovet Relay v2.1 Plugin routes (`/v1/plugins/dovet/...`).
 *
 * Author: Tanner
 *
 * Parity with Node `@osmat/server` (`routes-dovet-plugin.ts`) so `DovetStage`, `DovetComposerPicker`,
 * `DovetPluginSheet`, and right-sidebar file delivery work identically inside Osmat Android WebView.
 */
internal class LoopbackDovetRoutes(
    private val json: Json,
    private val dovetClient: DovetGatewayClient,
    private val workspaceRootProvider: () -> File,
) {
    fun tryHandle(
        req: LoopbackHttpCodec.ParsedHttpRequest,
        output: OutputStream,
        loopbackHost: String,
        boundPort: Int,
        keepAlive: Boolean = false,
    ): Boolean {
        if (!req.path.startsWith("/v1/plugins/dovet")) return false

        fun reply(status: Int, body: String): Boolean {
            LoopbackHttpCodec.writeJsonResponse(output, status, body, loopbackHost, boundPort, keepAlive)
            return true
        }

        if (req.method == "GET" && req.path == "/v1/plugins/dovet/config") {
            val payload = buildJsonObject {
                put("ok", true)
                put("config", dovetClient.publicConfigJson())
            }.toString()
            return reply(200, payload)
        }

        if ((req.method == "PATCH" || req.method == "PUT" || req.method == "POST") && req.path == "/v1/plugins/dovet/config") {
            val body = parseBody(req.body) ?: return reply(400, """{"ok":false,"error":"invalid_json"}""")
            try {
                dovetClient.saveConfig(
                    enabled = body["enabled"].boolOrNull(),
                    serverUrl = body["serverUrl"].strOrNull(),
                    authCode = body["authCode"].strOrNull(),
                    clearAuthCode = body["clearAuthCode"].boolOrNull() == true,
                    defaultRoom = body["defaultRoom"].strOrNull(),
                    senderId = body["senderId"].strOrNull(),
                    senderName = body["senderName"].strOrNull(),
                    enableAgentTools = body["enableAgentTools"].boolOrNull(),
                    notifyOnDeliver = body["notifyOnDeliver"].boolOrNull(),
                )
            } catch (e: DovetGuards.DovetUrlException) {
                val errPayload = buildJsonObject {
                    put("ok", false)
                    put("code", e.code)
                    put("error", e.message)
                    put("message", e.message)
                }.toString()
                return reply(400, errPayload)
            }
            val payload = buildJsonObject {
                put("ok", true)
                put("config", dovetClient.publicConfigJson())
            }.toString()
            return reply(200, payload)
        }

        if (req.method == "POST" && req.path == "/v1/plugins/dovet/probe") {
            val body = parseBody(req.body) ?: return reply(400, """{"ok":false,"error":"invalid_json"}""")
            val rawDraftServerUrl = body["serverUrl"].strOrNull()?.trim().orEmpty()
            if (!dovetClient.getConfig().enabled && rawDraftServerUrl.isEmpty()) {
                return reply(403, DovetHttpTransport.disabledProbeBody())
            }
            val res = dovetClient.probe(
                serverUrlOverride = body["serverUrl"].strOrNull(),
                authCodeOverride = body["authCode"].strOrNull(),
                clearAuthCode = body["clearAuthCode"].boolOrNull() == true,
            )
            return reply(res.status, res.bodyJson)
        }

        fun requireEnabled(): Boolean {
            if (dovetClient.getConfig().enabled) return true
            reply(409, DovetHttpTransport.errorBody("DOVET_PLUGIN_DISABLED", "Dovet 插件未启用。"))
            return false
        }

        if (!requireEnabled()) return true

        // On-device Android Loopback signals lightweight visible-only poll mode cleanly without holding socket threads.
        if (req.method == "GET" && req.path == "/v1/plugins/dovet/stream") {
            LoopbackHttpCodec.writeSseStreamHeaders(output, loopbackHost, boundPort)
            LoopbackHttpCodec.writeSseEvent(output, "connected", """{"type":"connected","mode":"poll","protocolVersion":2}""")
            return true
        }

        if (req.method == "GET" && req.path == "/v1/plugins/dovet/rooms") {
            val res = dovetClient.listRooms()
            return reply(res.status, res.bodyJson)
        }

        if (req.method == "GET" && req.path == "/v1/plugins/dovet/channels") {
            val res = dovetClient.listChannels()
            return reply(res.status, res.bodyJson)
        }

        if ((req.method == "PUT" || req.method == "POST") && req.path == "/v1/plugins/dovet/channels") {
            val body = parseBody(req.body) ?: return reply(400, """{"ok":false,"error":"invalid_json"}""")
            val room = body["room"].strOrNull()?.trim().orEmpty()
            if (room.isEmpty()) return reply(400, """{"ok":false,"code":"DOVET_INVALID_ROOM","error":"Field room is required."}""")
            val res = dovetClient.upsertChannel(
                room = room,
                title = body["title"].strOrNull(),
                kind = body["kind"].strOrNull(),
                subtitle = body["subtitle"].strOrNull(),
                accent = body["accent"].strOrNull(),
                pinned = body["pinned"].boolOrNull() == true,
            )
            return reply(res.status, res.bodyJson)
        }

        val chanMatch = Regex("^/v1/plugins/dovet/channels/([^/]+)$").matchEntire(req.path)
        if (chanMatch != null) {
            val roomSlug = decodeSegment(chanMatch.groupValues[1])
            if (req.method == "POST" || req.method == "PUT") {
                val body = parseBody(req.body) ?: return reply(400, """{"ok":false,"error":"invalid_json"}""")
                val res = dovetClient.upsertChannel(
                    room = roomSlug,
                    title = body["title"].strOrNull(),
                    kind = body["kind"].strOrNull(),
                    subtitle = body["subtitle"].strOrNull(),
                    accent = body["accent"].strOrNull(),
                    pinned = body["pinned"].boolOrNull() == true,
                )
                return reply(res.status, res.bodyJson)
            }
            if (req.method == "DELETE") {
                val res = dovetClient.deleteChannel(roomSlug)
                return reply(res.status, res.bodyJson)
            }
        }

        if (req.method == "GET" && req.path == "/v1/plugins/dovet/messages") {
            val room = req.query["room"]
            val limit = req.query["limit"]?.toIntOrNull() ?: 40
            val includeRooms = req.query["includeRooms"] == "1"
            val beforeId = req.query["beforeId"]?.toIntOrNull()
            val afterId = req.query["afterId"]?.toIntOrNull()
            val res = dovetClient.listMessages(
                room = room,
                limit = limit,
                includeRooms = includeRooms,
                beforeId = beforeId,
                afterId = afterId,
            )
            return reply(res.status, res.bodyJson)
        }

        if (req.method == "POST" && req.path == "/v1/plugins/dovet/text") {
            val body = parseBody(req.body) ?: return reply(400, """{"ok":false,"error":"invalid_json"}""")
            val clientMsgId = body["clientMessageId"].strOrNull()
                ?: body["meta"].objOrNull()?.get("clientMessageId").strOrNull()
                ?: headerDecoded(req.rawHeaders, "x-dovet-idempotency-key")
            val res = dovetClient.deliver(
                workspaceRoot = workspaceRootProvider(),
                relPath = null,
                text = body["text"].strOrNull(),
                summary = body["summary"].strOrNull(),
                room = body["room"].strOrNull(),
                senderNameOverride = body["senderName"].strOrNull(),
                clientMessageId = clientMsgId,
            )
            return reply(res.status, res.bodyJson)
        }

        if (req.method == "POST" && req.path == "/v1/plugins/dovet/upload") {
            val fileName = headerDecoded(req.rawHeaders, "x-dovet-filename") ?: req.query["filename"] ?: "upload.bin"
            val room = headerDecoded(req.rawHeaders, "x-dovet-room") ?: req.query["room"]
            val summary = headerDecoded(req.rawHeaders, "x-dovet-summary")
            val sender = headerDecoded(req.rawHeaders, "x-dovet-sender")
            val senderName = headerDecoded(req.rawHeaders, "x-dovet-sender-name")
            val allowSidecar = headerDecoded(req.rawHeaders, "x-dovet-allow-sidecar") == "true"
            val clientMsgId = headerDecoded(req.rawHeaders, "x-dovet-idempotency-key") ?: req.query["clientMessageId"]
            val res = dovetClient.uploadBytes(
                fileName = fileName,
                bytes = req.bodyBytes,
                room = room,
                summary = summary,
                senderOverride = sender,
                senderNameOverride = senderName,
                allowSidecar = allowSidecar,
                clientMessageId = clientMsgId,
            )
            return reply(res.status, res.bodyJson)
        }

        if (req.method == "POST" && (req.path == "/v1/plugins/dovet/deliver-workspace-file" || req.path == "/v1/plugins/dovet/deliver")) {
            val body = parseBody(req.body) ?: return reply(400, """{"ok":false,"error":"invalid_json"}""")
            val clientMsgId = body["clientMessageId"].strOrNull()
                ?: body["meta"].objOrNull()?.get("clientMessageId").strOrNull()
                ?: headerDecoded(req.rawHeaders, "x-dovet-idempotency-key")
            val res = dovetClient.deliver(
                workspaceRoot = workspaceRootProvider(),
                relPath = body["path"].strOrNull(),
                text = body["text"].strOrNull(),
                summary = body["summary"].strOrNull(),
                room = body["room"].strOrNull(),
                senderNameOverride = body["senderName"].strOrNull(),
                allowSidecar = body["allowSidecar"].boolOrNull() == true,
                clientMessageId = clientMsgId,
            )
            return reply(res.status, res.bodyJson)
        }

        if (req.method == "POST" && (req.path == "/v1/plugins/dovet/pull-to-workspace" || req.path == "/v1/plugins/dovet/pull")) {
            val body = parseBody(req.body) ?: return reply(400, """{"ok":false,"error":"invalid_json"}""")
            val messageId = body["messageId"].intOrNull()
                ?: body["messageId"].strOrNull()?.toIntOrNull()
                ?: -1
            val destPath = body["targetPath"].strOrNull()
                ?: body["destPath"].strOrNull()
            val res = dovetClient.pullFile(
                workspaceRoot = workspaceRootProvider(),
                messageId = messageId,
                room = body["room"].strOrNull(),
                destPath = destPath,
            )
            return reply(res.status, res.bodyJson)
        }

        val revokeMatch = if (req.method == "DELETE") {
            Regex("^/v1/plugins/dovet/(?:revoke|messages)/(\\d+)$").matchEntire(req.path)
        } else {
            null
        }
        if (revokeMatch != null) {
            val id = revokeMatch.groupValues[1].toIntOrNull() ?: -1
            val res = dovetClient.revokeMessage(id, req.query["room"])
            return reply(res.status, res.bodyJson)
        }

        val fileMatch = if (req.method == "GET") {
            Regex("^/v1/plugins/dovet/file/([0-9a-fA-F]{32})(?:/(.+))?$").matchEntire(req.path)
        } else {
            null
        }
        if (fileMatch != null) {
            val cache = fileMatch.groupValues[1]
            val rawName = fileMatch.groupValues.getOrNull(2)?.takeIf { it.isNotBlank() }?.let(::decodeSegment) ?: "$cache.bin"
            val streamErr = dovetClient.streamProxyFile(cache, rawName) { safeName, contentType, contentLength ->
                val ext = safeName.substringAfterLast('.', "").lowercase()
                val forceDownload = req.query["download"] == "1" || ext !in DovetGuards.SAFE_INLINE_EXTS
                val dispType = if (forceDownload) "attachment" else "inline"
                val encName = URLEncoder.encode(safeName, StandardCharsets.UTF_8.name()).replace("+", "%20")
                LoopbackHttpCodec.writeBinaryStreamHeaders(
                    output = output,
                    status = 200,
                    contentType = if (forceDownload) "application/octet-stream" else contentType,
                    contentLength = contentLength,
                    contentDisposition = "$dispType; filename*=UTF-8''$encName",
                    loopbackHost = loopbackHost,
                    boundPort = boundPort,
                )
                output
            }
            if (streamErr != null) return reply(streamErr.status, streamErr.bodyJson)
            return true
        }

        return false
    }

    private fun parseBody(raw: String): JsonObject? =
        if (raw.isBlank()) buildJsonObject {} else json.parseObjectOrNull(raw)

    private fun decodeSegment(raw: String): String =
        LoopbackHttpCodec.decodeUrlPath(raw)

    internal fun headerDecoded(headers: Map<String, String>, key: String): String? {
        val raw = headers.entries.firstOrNull { it.key.equals(key, ignoreCase = true) }?.value ?: return null
        val decoded = if ('%' in raw) {
            runCatching { LoopbackHttpCodec.decodeUrlPath(raw) }.getOrDefault(raw)
        } else {
            raw
        }
        return decoded.trim()
    }
}
