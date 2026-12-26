package dev.tanner.osmat.dovet

import dev.tanner.osmat.keepalive.HttpOriginGuard
import dev.tanner.osmat.keepalive.LoopbackHttpSupport
import dev.tanner.osmat.keepalive.arrOrNull
import dev.tanner.osmat.keepalive.boolOrNull
import dev.tanner.osmat.keepalive.intOrNull
import dev.tanner.osmat.keepalive.objOrNull
import dev.tanner.osmat.keepalive.parseObjectOrNull
import dev.tanner.osmat.keepalive.strOrNull
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.StandardCopyOption

/**
 * Pure-JDK Dovet Relay Protocol v2.1 Gateway Client (`DovetGatewayClient.kt`) for Osmat Android Edge.
 *
 * Author: Tanner
 *
 * Zero Ktor/OkHttp dependencies (keeps APK lean).
 * Persists credentials encrypted in [SecureConfigStore] (AES-256-GCM), enforces origin-change
 * secret wipe, outbound sensitive-file fence, sidecar noise guard, canonical workspace jail,
 * 2 MiB chunk upload, binary proxy download, and Relay v2.1 cursor-paginated inbox reads.
 */
class DovetGatewayClient(
    private val configStore: SecureConfigStore,
    private val json: Json = Json { ignoreUnknownKeys = true },
) {
    private val sendDedup = DovetSendDeduplicator()
    data class DovetConfig(
        val enabled: Boolean = false,
        val serverUrl: String = DEFAULT_SERVER_URL,
        val authCode: String = "",
        val defaultRoom: String = DEFAULT_ROOM,
        val senderId: String = DEFAULT_SENDER_ID,
        val senderName: String = DEFAULT_SENDER_NAME,
        val enableAgentTools: Boolean = true,
        val notifyOnDeliver: Boolean = false,
    ) {
        fun effectiveServerUrl(): String = serverUrl.trim().ifEmpty { DEFAULT_SERVER_URL }

        fun configSource(): String =
            if (authCode.isNotBlank() || (serverUrl.isNotBlank() && serverUrl != DEFAULT_SERVER_URL)) "saved" else "default"

        fun toPublicJson(): JsonObject = buildJsonObject {
            val preview = DovetGuards.maskSecret(authCode)
            put("enabled", enabled)
            put("serverUrl", serverUrl)
            put("effectiveServerUrl", effectiveServerUrl())
            put("hasAuthCode", authCode.isNotBlank())
            put("authCodePreview", preview)
            put("authCodeMasked", preview)
            put("defaultRoom", defaultRoom)
            put("senderId", senderId)
            put("senderName", senderName)
            put("autoDiscoverLocalConfig", false)
            put("enableAgentTools", enableAgentTools)
            put("notifyOnDeliver", notifyOnDeliver)
            put("configSource", configSource())
        }
    }

    data class CallResult(
        val ok: Boolean,
        val status: Int,
        val bodyJson: String,
    )

    data class BinaryDownloadResult(
        val ok: Boolean,
        val status: Int,
        val bytes: ByteArray,
        val contentType: String,
        val fileName: String,
        val errorJson: String? = null,
    )

    fun getConfig(): DovetConfig = DovetConfig(
        enabled = configStore.getSecret(KEY_ENABLED) == "true",
        serverUrl = configStore.getSecret(KEY_SERVER_URL)?.trim()?.ifEmpty { DEFAULT_SERVER_URL } ?: DEFAULT_SERVER_URL,
        authCode = configStore.getSecret(KEY_AUTH_CODE)?.trim().orEmpty(),
        defaultRoom = configStore.getSecret(KEY_DEFAULT_ROOM)?.trim() ?: DEFAULT_ROOM,
        senderId = DovetGuards.normalizeSenderId(configStore.getSecret(KEY_SENDER_ID), DEFAULT_SENDER_ID),
        senderName = configStore.getSecret(KEY_SENDER_NAME)?.trim()?.ifEmpty { DEFAULT_SENDER_NAME } ?: DEFAULT_SENDER_NAME,
        enableAgentTools = configStore.getSecret(KEY_ENABLE_AGENT_TOOLS) != "false",
        notifyOnDeliver = configStore.getSecret(KEY_NOTIFY_ON_DELIVER) == "true",
    )

    fun saveConfig(
        enabled: Boolean? = null,
        serverUrl: String? = null,
        authCode: String? = null,
        clearAuthCode: Boolean = false,
        defaultRoom: String? = null,
        senderId: String? = null,
        senderName: String? = null,
        enableAgentTools: Boolean? = null,
        notifyOnDeliver: Boolean? = null,
    ): DovetConfig {
        val prevEffectiveUrl = configStore.getSecret(KEY_SERVER_URL)?.trim()?.ifEmpty { DEFAULT_SERVER_URL } ?: DEFAULT_SERVER_URL
        val nextUrl = serverUrl?.let { DovetGuards.normalizeBaseUrl(it) }
        val nextEffectiveUrl = nextUrl?.ifEmpty { DEFAULT_SERVER_URL }
        val originChanged = nextEffectiveUrl != null &&
            prevEffectiveUrl != nextEffectiveUrl &&
            !HttpOriginGuard.isSameOrigin(prevEffectiveUrl, nextEffectiveUrl)

        val effectiveAuthCode = authCode?.takeUnless { LoopbackHttpSupport.isMaskedSecretPlaceholder(it) }
        enabled?.let { configStore.putSecret(KEY_ENABLED, if (it) "true" else "false") }
        nextUrl?.let { configStore.putSecret(KEY_SERVER_URL, it.ifEmpty { DEFAULT_SERVER_URL }) }
        if (clearAuthCode || (originChanged && effectiveAuthCode.isNullOrBlank())) {
            configStore.removeSecret(KEY_AUTH_CODE)
        } else if (!effectiveAuthCode.isNullOrBlank()) {
            configStore.putSecret(KEY_AUTH_CODE, effectiveAuthCode.replace("\r", "").replace("\n", "").trim())
        }
        defaultRoom?.let { raw ->
            val trimmed = raw.trim()
            if (trimmed.isEmpty() || DovetGuards.ROOM_RE.matches(trimmed)) {
                configStore.putSecret(KEY_DEFAULT_ROOM, trimmed.lowercase())
            }
        }
        senderId?.takeIf { it.isNotBlank() }?.let {
            configStore.putSecret(KEY_SENDER_ID, DovetGuards.normalizeSenderId(it, DEFAULT_SENDER_ID))
        }
        senderName?.trim()?.takeIf { it.isNotEmpty() }?.let { configStore.putSecret(KEY_SENDER_NAME, it.take(48)) }
        enableAgentTools?.let { configStore.putSecret(KEY_ENABLE_AGENT_TOOLS, if (it) "true" else "false") }
        notifyOnDeliver?.let { configStore.putSecret(KEY_NOTIFY_ON_DELIVER, if (it) "true" else "false") }
        return getConfig()
    }

    fun publicConfigJson(): JsonObject = getConfig().toPublicJson()

    fun probe(
        serverUrlOverride: String? = null,
        authCodeOverride: String? = null,
        clearAuthCode: Boolean = false,
    ): CallResult {
        val cfg = getConfig()
        val overrideBase = try {
            serverUrlOverride?.trim()?.takeIf { it.isNotEmpty() }?.let(DovetGuards::validateServerUrl)
        } catch (e: DovetGuards.DovetUrlException) {
            return errorResult(400, e.code, e.message)
        }
        val targetBase = resolveValidatedBaseUrl(overrideBase ?: cfg.effectiveServerUrl())
            .getOrElse { e -> return urlErrorResult(e) }
        val sameOrigin = overrideBase == null || HttpOriginGuard.isSameOrigin(targetBase, cfg.effectiveServerUrl())
        val savedMasked = DovetGuards.maskSecret(cfg.authCode)
        val explicitAuth = authCodeOverride?.trim()?.takeIf {
            it.isNotEmpty() && !LoopbackHttpSupport.isMaskedSecretPlaceholder(it, savedMasked)
        }
        val targetAuth = explicitAuth ?: if (!clearAuthCode && sameOrigin) cfg.authCode else ""

        val started = System.currentTimeMillis()
        val serverResp = httpRequest("GET", "$targetBase/server", headers = mapOf("Cache-Control" to "no-store"))
        val latencyMs = (System.currentTimeMillis() - started).coerceAtLeast(1L)
        if (!serverResp.ok) {
            val errCode = if (serverResp.errorMessage == "DOVET_REDIRECT_BLOCKED") "DOVET_REDIRECT_BLOCKED" else "DOVET_UNREACHABLE"
            val msg = serverResp.errorMessage ?: "无法连接 Dovet 中转服务"
            return CallResult(false, 502, DovetHttpTransport.probeErrorBody(targetBase, latencyMs, cfg.configSource(), errCode, msg))
        }
        val infoObj = json.parseObjectOrNull(serverResp.bodyText) ?: return CallResult(
            false,
            502,
            DovetHttpTransport.probeErrorBody(targetBase, latencyMs, cfg.configSource(), "DOVET_INVALID_JSON", "探测 Dovet 服务返回了非 JSON 响应。"),
        )
        val infoCode = infoObj["code"].intOrNull()
        if (infoCode != null && infoCode >= 400) {
            return errorResult(if (infoCode in 400..599) infoCode else 502, "DOVET_UPSTREAM_ERROR", "Dovet 服务响应异常 ($infoCode)")
        }
        val authRequired = infoObj["auth"].boolOrNull() == true
        val protoVer = infoObj["protocolVersion"].intOrNull() ?: 1
        val caps = infoObj["capabilities"].arrOrNull() ?: JsonArray(emptyList())

        var authValid = !authRequired
        var roomsCount: Int? = null
        if (!authRequired || targetAuth.isNotBlank()) {
            val roomsResp = httpRequest("GET", "$targetBase/rooms", headers = buildHeaders(targetAuth, cfg.senderId, cfg.senderName))
            val (roomsObj, roomsErr) = DovetHttpTransport.parseEnvelope(json, roomsResp, "校验 Dovet 权限")
            if (roomsErr != null) {
                val probeErr = DovetHttpTransport.probeErrorFromEnvelope(json, roomsErr, targetBase, latencyMs, cfg.configSource())
                if (probeErr != null) return CallResult(false, probeErr.first, probeErr.second)
                authValid = false
            } else {
                authValid = true
                roomsCount = roomsObj?.get("result").objOrNull()?.get("rooms").arrOrNull()?.size ?: 0
            }
        }

        val payload = buildJsonObject {
            put("ok", authValid)
            put("serverUrl", targetBase)
            put("baseUrl", targetBase)
            put("latencyMs", latencyMs)
            put("authRequired", authRequired)
            put("authValid", authValid)
            put("protocolVersion", protoVer)
            put("capabilities", caps)
            put("configSource", cfg.configSource())
            roomsCount?.let { put("roomsCount", it) }
            if (!authValid) {
                put("error", "DOVET_AUTH_FAILED")
                put("message", "访问密码错误或未填写。")
            }
        }.toString()
        return CallResult(authValid, if (authValid) 200 else 401, payload)
    }

    fun listRooms(): CallResult {
        val cfg = getConfig()
        if (!cfg.enabled) return disabledError()
        val base = resolveValidatedBaseUrl(cfg.effectiveServerUrl()).getOrElse { return urlErrorResult(it) }
        val resp = httpRequest("GET", "$base/rooms", headers = buildHeaders(cfg.authCode, cfg.senderId, cfg.senderName))
        val (envObj, envErr) = parseEnvelope(resp, "读取 Dovet 对象列表失败")
        if (envErr != null) return envErr
        val rooms = envObj?.get("result").objOrNull()?.get("rooms").arrOrNull() ?: JsonArray(emptyList())
        return CallResult(true, 200, buildJsonObject { put("ok", true); put("rooms", rooms) }.toString())
    }

    fun listChannels(): CallResult {
        val cfg = getConfig()
        if (!cfg.enabled) return disabledError()
        val base = resolveValidatedBaseUrl(cfg.effectiveServerUrl()).getOrElse { return urlErrorResult(it) }
        val resp = httpRequest("GET", "$base/channels", headers = buildHeaders(cfg.authCode, cfg.senderId, cfg.senderName))
        if (resp.status == 404) {
            return CallResult(true, 200, buildJsonObject { put("ok", true); put("channels", builtinChannelsJson()) }.toString())
        }
        val (envObj, envErr) = parseEnvelope(resp, "读取 Dovet 频道列表失败")
        if (envErr != null) return envErr
        val channels = envObj?.get("result").objOrNull()?.get("channels").arrOrNull() ?: builtinChannelsJson()
        return CallResult(true, 200, buildJsonObject { put("ok", true); put("channels", channels) }.toString())
    }

    fun upsertChannel(
        room: String,
        title: String?,
        kind: String?,
        subtitle: String?,
        accent: String?,
        pinned: Boolean,
    ): CallResult {
        val cfg = getConfig()
        if (!cfg.enabled) return disabledError()
        val base = resolveValidatedBaseUrl(cfg.effectiveServerUrl()).getOrElse { return urlErrorResult(it) }
        val normRoom = DovetGuards.normalizeRoom(room, cfg.defaultRoom)
            ?: return errorResult(400, "DOVET_INVALID_ROOM", "房间标识格式无效。")
        val seg = if (normRoom.isEmpty()) "_default" else URLEncoder.encode(normRoom, StandardCharsets.UTF_8.name())
        val reqBody = buildJsonObject {
            put("title", title?.trim()?.ifEmpty { null } ?: normRoom.ifEmpty { "设备互传" })
            put("kind", kind?.trim()?.ifEmpty { "custom" } ?: "custom")
            put("subtitle", subtitle?.trim().orEmpty())
            put("accent", accent?.trim()?.ifEmpty { "violet" } ?: "violet")
            put("pinned", pinned)
        }.toString()
        val resp = httpRequest(
            "PUT",
            "$base/channels/$seg",
            headers = buildHeaders(cfg.authCode, cfg.senderId, cfg.senderName, contentType = "application/json; charset=utf-8"),
            bodyBytes = reqBody.toByteArray(StandardCharsets.UTF_8),
        )
        val (envObj, envErr) = parseEnvelope(resp, "注册 Dovet 对象失败")
        if (envErr != null) return envErr
        val channel = envObj?.get("result").objOrNull()?.get("channel") ?: buildJsonObject { put("room", normRoom) }
        return CallResult(true, 200, buildJsonObject { put("ok", true); put("channel", channel) }.toString())
    }

    fun deleteChannel(room: String): CallResult {
        val cfg = getConfig()
        if (!cfg.enabled) return disabledError()
        val base = resolveValidatedBaseUrl(cfg.effectiveServerUrl()).getOrElse { return urlErrorResult(it) }
        val normRoom = DovetGuards.normalizeRoom(room, "")
            ?: return errorResult(400, "DOVET_INVALID_ROOM", "房间标识格式无效。")
        if (normRoom.isEmpty() || normRoom == DEFAULT_ROOM) {
            return errorResult(400, "DOVET_BUILTIN_CHANNEL", "内置频道不可删除。")
        }
        val seg = URLEncoder.encode(normRoom, StandardCharsets.UTF_8.name())
        val resp = httpRequest(
            "DELETE",
            "$base/channels/$seg",
            headers = buildHeaders(cfg.authCode, cfg.senderId, cfg.senderName),
        )
        val (envObj, envErr) = parseEnvelope(resp, "删除 Dovet 频道失败")
        if (envErr != null) return envErr
        val existed = envObj?.get("result").objOrNull()?.get("existed").boolOrNull() ?: true
        return CallResult(
            true,
            200,
            buildJsonObject { put("ok", true); put("room", normRoom); put("existed", existed) }.toString(),
        )
    }

    fun listMessages(
        room: String? = null,
        limit: Int = 30,
        includeRooms: Boolean = false,
        beforeId: Int? = null,
        afterId: Int? = null,
    ): CallResult {
        val cfg = getConfig()
        if (!cfg.enabled) return errorResult(409, "DOVET_PLUGIN_DISABLED", "Dovet 插件未启用。")
        val base = resolveValidatedBaseUrl(cfg.effectiveServerUrl()).getOrElse { return urlErrorResult(it) }
        val targetRoom = if (room == "*") "*" else (DovetGuards.normalizeRoom(room, cfg.defaultRoom)
            ?: return errorResult(400, "DOVET_INVALID_ROOM", "房间标识格式无效。"))
        val bounded = limit.coerceIn(1, 100)
        val encRoom = URLEncoder.encode(targetRoom, StandardCharsets.UTF_8.name())
        val qs = buildString {
            append("room=").append(encRoom).append("&limit=").append(bounded)
            if (beforeId != null && beforeId >= 0) append("&beforeId=").append(beforeId)
            if (afterId != null && afterId >= 0) append("&afterId=").append(afterId)
        }
        val resp = httpRequest(
            "GET",
            "$base/messages?$qs",
            headers = buildHeaders(cfg.authCode, cfg.senderId, cfg.senderName),
        )
        val (envObj, envErr) = parseEnvelope(resp, "读取 Dovet 消息列表失败")
        if (envErr != null) return envErr
        val resultObj = envObj?.get("result").objOrNull()
        val rawItems = resultObj?.get("items").arrOrNull() ?: JsonArray(emptyList())
        val hasMore = resultObj?.get("hasMore").boolOrNull() ?: false
        val total = resultObj?.get("total").intOrNull() ?: rawItems.size

        val enriched = buildJsonArray {
            for (el in rawItems) {
                val obj = el as? JsonObject ?: continue
                add(
                    buildJsonObject {
                        for ((k, v) in obj) put(k, v)
                        val type = obj["type"].strOrNull()
                        val content = obj["content"].strOrNull()
                        val existingText = obj["text"].strOrNull()
                        if (type == "text") {
                            val decoded = existingText ?: content?.let(DovetGuards::decodeHtmlText).orEmpty()
                            put("text", decoded)
                            put("plainText", decoded)
                        }
                        if ("room" !in obj) put("room", targetRoom)
                        val cache = obj["cache"].strOrNull()?.trim()
                        val name = obj["name"].strOrNull()
                        if (type == "file" && !cache.isNullOrBlank()) {
                            val safeName = DovetGuards.sanitizeFileName(name ?: "$cache.bin")
                            val encName = URLEncoder.encode(safeName, StandardCharsets.UTF_8.name()).replace("+", "%20")
                            val resolvedUrl = if (DovetGuards.CACHE_UUID_RE.matches(cache)) {
                                "/v1/plugins/dovet/file/${cache.lowercase()}/$encName"
                            } else {
                                val encCache = URLEncoder.encode(cache, StandardCharsets.UTF_8.name()).replace("+", "%20")
                                "$base/file/$encCache/$encName"
                            }
                            put("fileUrl", resolvedUrl)
                        }
                    },
                )
            }
        }
        val roomsEl = if (includeRooms) {
            val r = httpRequest("GET", "$base/rooms", headers = buildHeaders(cfg.authCode, cfg.senderId, cfg.senderName))
            val (rObj, rErr) = parseEnvelope(r, "rooms")
            if (rErr == null) rObj?.get("result").objOrNull()?.get("rooms") else null
        } else {
            null
        }
        val payload = buildJsonObject {
            put("ok", true)
            put("room", targetRoom)
            put("items", enriched)
            put("hasMore", hasMore)
            put("total", total)
            roomsEl?.let { put("rooms", it) }
        }.toString()
        return CallResult(true, 200, payload)
    }

    fun uploadBytes(
        fileName: String,
        bytes: ByteArray,
        room: String? = null,
        summary: String? = null,
        senderOverride: String? = null,
        senderNameOverride: String? = null,
        allowSidecar: Boolean = false,
        clientMessageId: String? = null,
    ): CallResult {
        val cfg = getConfig()
        if (!cfg.enabled) return errorResult(409, "DOVET_PLUGIN_DISABLED", "Dovet 插件未启用。")
        if (bytes.isEmpty()) return errorResult(400, "DOVET_EMPTY_FILE", "文件内容为空。")
        if (bytes.size.toLong() > MAX_FILE_BYTES) return errorResult(413, "DOVET_FILE_TOO_LARGE", "文件超过 256 MB 限制。")
        val base = resolveValidatedBaseUrl(cfg.effectiveServerUrl()).getOrElse { return urlErrorResult(it) }
        DovetGuards.checkOutboundPathSafety(fileName)?.let { return errorResult(403, "DOVET_SENSITIVE_FILE_BLOCKED", it) }
        val safeName = DovetGuards.sanitizeFileName(fileName)
        DovetGuards.checkOutboundPathSafety(safeName)?.let { return errorResult(403, "DOVET_SENSITIVE_FILE_BLOCKED", it) }
        if (!allowSidecar) {
            DovetGuards.checkDeliverableQuality(safeName)?.let { return errorResult(400, "DOVET_SIDECAR_BLOCKED", it) }
        }
        val targetRoom = DovetGuards.normalizeRoom(room, cfg.defaultRoom)
            ?: return errorResult(400, "DOVET_INVALID_ROOM", "房间标识格式无效。")
        val senderId = DovetGuards.normalizeSenderId(senderOverride, cfg.senderId)
        val senderName = senderNameOverride?.trim()?.ifEmpty { null } ?: cfg.senderName
        val cleanSummary = summary?.trim()?.take(64).orEmpty()
        val normClientMsgId = DovetSendDeduplicator.normalizeClientMessageId(clientMessageId)
        val metaJson = DovetSendDeduplicator.buildDeliveryMetaJson(cleanSummary, clientMessageId = normClientMsgId)
        val runUpload = {
            val (st, body) = DovetHttpTransport.uploadChunkedStream(
                json, base, cfg.authCode, targetRoom, senderId, senderName, metaJson, safeName, bytes.size.toLong(),
            ) { consumer ->
                var offset = 0
                while (offset < bytes.size) {
                    val end = (offset + CHUNK_SIZE_BYTES).coerceAtMost(bytes.size)
                    val err = consumer(bytes.copyOfRange(offset, end))
                    if (err != null) return@uploadChunkedStream err
                    offset = end
                }
                null
            }
            CallResult(st in 200..299, st, body)
        }
        if (normClientMsgId == null) return runUpload()
        return sendDedup.executeWithInboxReconcile(
            DovetSendDeduplicator.Key(base, targetRoom, "upload", normClientMsgId),
            json, "file", targetRoom, senderId, senderName, fetchInbox = { listMessages(targetRoom, limit = 30) }, action = runUpload,
        )
    }

    fun deliver(
        workspaceRoot: File,
        relPath: String? = null,
        text: String? = null,
        summary: String? = null,
        room: String? = null,
        senderNameOverride: String? = null,
        allowSidecar: Boolean = false,
        clientMessageId: String? = null,
    ): CallResult {
        val cfg = getConfig()
        if (!cfg.enabled) return errorResult(409, "DOVET_PLUGIN_DISABLED", "Dovet 插件未启用。")
        val baseUrl = resolveValidatedBaseUrl(cfg.effectiveServerUrl()).getOrElse { return urlErrorResult(it) }

        val cleanPath = relPath?.trim().orEmpty()
        val cleanText = text?.trim().orEmpty()
        val cleanSummary = summary?.trim()?.take(64).orEmpty()
        if (cleanPath.isEmpty() && cleanText.isEmpty()) {
            return errorResult(400, "DOVET_EMPTY_PAYLOAD", "至少需要提供文件路径 (path) 或文本内容 (text)。")
        }
        val targetRoom = DovetGuards.normalizeRoom(room, cfg.defaultRoom)
            ?: return errorResult(400, "DOVET_INVALID_ROOM", "房间标识格式无效。")

        val senderName = senderNameOverride?.trim()?.ifEmpty { null } ?: cfg.senderName
        val normClientMsgId = DovetSendDeduplicator.normalizeClientMessageId(clientMessageId)
        val wsName = workspaceRoot.name.ifBlank { "workspace" }

        var targetFile: File? = null
        if (cleanPath.isNotEmpty()) {
            DovetGuards.checkOutboundPathSafety(cleanPath)?.let { return errorResult(403, "DOVET_SENSITIVE_FILE_BLOCKED", it) }
            if (!allowSidecar) {
                DovetGuards.checkDeliverableQuality(cleanPath)?.let { return errorResult(400, "DOVET_SIDECAR_BLOCKED", it) }
            }
            val rootCanon = workspaceRoot.canonicalFile
            val candidate = File(rootCanon, cleanPath).canonicalFile
            if (!DovetGuards.isWithinDir(rootCanon, candidate)) {
                return errorResult(403, "DOVET_PATH_OUTSIDE_WORKSPACE", "目标文件路径超出工作区边界。")
            }
            val relCanon = candidate.relativeTo(rootCanon).path.replace('\\', '/')
            DovetGuards.checkOutboundPathSafety(relCanon)?.let { return errorResult(403, "DOVET_SENSITIVE_FILE_BLOCKED", it) }
            if (!candidate.isFile) return errorResult(404, "DOVET_FILE_NOT_FOUND", "工作区内未找到文件 \"$cleanPath\"。")
            val len = candidate.length()
            if (len <= 0L) return errorResult(400, "DOVET_EMPTY_FILE", "\"$cleanPath\" 为空文件。")
            if (len > MAX_FILE_BYTES) return errorResult(413, "DOVET_FILE_TOO_LARGE", "\"$cleanPath\" 超过 256 MB 限制。")
            targetFile = candidate
        }

        var textMsgId: Int? = null
        var textUrl: String? = null
        if (cleanText.isNotEmpty()) {
            val textKeyId = normClientMsgId?.let { if (targetFile != null) DovetSendDeduplicator.derivePartClientMessageId(it, ":text") else it }
            val textMetaJson = DovetSendDeduplicator.buildDeliveryMetaJson(cleanSummary, wsName, textKeyId)
            val sendTextAction = {
                val resp = httpRequest(
                    "POST", DovetGuards.withRoom(baseUrl, "/text", targetRoom),
                    headers = buildHeaders(cfg.authCode, cfg.senderId, senderName, "text/plain; charset=utf-8", textMetaJson),
                    bodyBytes = cleanText.toByteArray(StandardCharsets.UTF_8),
                )
                val (envObj, envErr) = parseEnvelope(resp, "发送文本到 Dovet 失败")
                if (envErr != null) {
                    envErr
                } else {
                    val resObj = envObj?.get("result").objOrNull()
                    val payload = DovetSendDeduplicator.buildTextDeliverPayload(
                        targetRoom, cfg.senderId, senderName, resObj?.get("id").intOrNull(), resObj?.get("url").strOrNull(),
                    )
                    CallResult(true, 200, payload)
                }
            }
            val textRes = if (textKeyId != null) {
                sendDedup.executeWithInboxReconcile(
                    DovetSendDeduplicator.Key(baseUrl, targetRoom, "text", textKeyId),
                    json, "text", targetRoom, cfg.senderId, senderName, fetchInbox = { listMessages(targetRoom, limit = 30) }, action = sendTextAction,
                )
            } else {
                sendTextAction()
            }
            if (!textRes.ok || targetFile == null) return textRes
            val parsedText = json.parseObjectOrNull(textRes.bodyJson)
            textMsgId = parsedText?.get("textMessageId").intOrNull()
            textUrl = parsedText?.get("textUrl").strOrNull()
        }

        val file = targetFile ?: return errorResult(400, "DOVET_EMPTY_PAYLOAD", "至少需要提供文件路径 (path) 或文本内容 (text)。")
        val committedTextMsgId = textMsgId
        val committedTextUrl = textUrl
        val safeName = DovetGuards.sanitizeFileName(file.name)
        val fileKeyId = normClientMsgId?.let { if (cleanText.isNotEmpty()) DovetSendDeduplicator.derivePartClientMessageId(it, ":file") else it }
        val fileMetaJson = DovetSendDeduplicator.buildDeliveryMetaJson(cleanSummary, wsName, fileKeyId)
        val uploadFileAction = {
            val (st, body) = DovetHttpTransport.uploadChunkedStream(
                json, baseUrl, cfg.authCode, targetRoom, cfg.senderId, senderName, fileMetaJson, safeName, file.length(),
                extraTextMsgId = committedTextMsgId,
            ) { consumer ->
                val buf = ByteArray(CHUNK_SIZE_BYTES)
                file.inputStream().use { input ->
                    while (true) {
                        val read = input.read(buf)
                        if (read <= 0) break
                        val err = consumer(if (read == buf.size) buf else buf.copyOf(read))
                        if (err != null) return@uploadChunkedStream err
                    }
                }
                null
            }
            val finalBody = if (st !in 200..299 && committedTextMsgId != null) {
                DovetSendDeduplicator.attachPartialTextReceipt(json, body, committedTextMsgId, committedTextUrl)
            } else {
                body
            }
            CallResult(st in 200..299, st, finalBody)
        }
        if (fileKeyId == null) return uploadFileAction()
        return sendDedup.executeWithInboxReconcile(
            DovetSendDeduplicator.Key(baseUrl, targetRoom, "deliver-workspace-file", fileKeyId),
            json, "file", targetRoom, cfg.senderId, senderName, committedTextMsgId, fetchInbox = { listMessages(targetRoom, limit = 30) }, action = uploadFileAction,
        )
    }

    fun pullFile(
        workspaceRoot: File,
        messageId: Int,
        room: String? = null,
        destPath: String? = null,
    ): CallResult {
        val cfg = getConfig()
        if (!cfg.enabled) return disabledError()
        if (messageId < 0) return errorResult(400, "DOVET_INVALID_MESSAGE_ID", "无效的 Dovet 消息 ID。")
        if (destPath != null && destPath.trim().isNotEmpty()) {
            DovetGuards.validatePullRelativePath(destPath)?.let { return errorResult(it.status, it.code, it.message) }
        }
        val targetRoom = DovetGuards.normalizeRoom(room, cfg.defaultRoom)
            ?: return errorResult(400, "DOVET_INVALID_ROOM", "房间标识格式无效。")

        val base = resolveValidatedBaseUrl(cfg.effectiveServerUrl()).getOrElse { return urlErrorResult(it) }
        val beforeCursor = if (messageId < Int.MAX_VALUE) messageId + 1 else null
        val listRes = listMessages(targetRoom, limit = 50, includeRooms = false, beforeId = beforeCursor)
        if (!listRes.ok) return listRes
        val items = json.parseObjectOrNull(listRes.bodyJson)?.get("items").arrOrNull()
            ?: JsonArray(emptyList())
        val item = items.firstOrNull { it.objOrNull()?.get("id").intOrNull() == messageId }.objOrNull()
            ?: return errorResult(404, "DOVET_MESSAGE_NOT_FOUND", "未找到消息 #$messageId。")
        if (item["type"].strOrNull() != "file") {
            return errorResult(400, "DOVET_NOT_A_FILE_MESSAGE", "消息 #$messageId 不是文件类型。")
        }
        val cache = item["cache"].strOrNull()?.trim().orEmpty()
        if (cache.isEmpty()) return errorResult(400, "DOVET_INVALID_FILE", "消息缺少文件缓存标识。")
        val safeName = DovetGuards.sanitizeFileName(item["name"].strOrNull() ?: "dovet-$messageId.bin")
        val (pullTarget, jailErr) = DovetGuards.resolveSafePullDestination(workspaceRoot, destPath, safeName)
        if (jailErr != null || pullTarget == null) {
            return errorResult(jailErr?.status ?: 403, jailErr?.code ?: "DOVET_FORBIDDEN_PATH", jailErr?.message ?: "目标保存路径非法。")
        }
        val rootCanon = pullTarget.rootDir
        val destFile = pullTarget.destFile

        val encCache = URLEncoder.encode(cache, StandardCharsets.UTF_8.name()).replace("+", "%20")
        val encName = URLEncoder.encode(safeName, StandardCharsets.UTF_8.name()).replace("+", "%20")
        val ext = safeName.substringAfterLast('.', "").lowercase()
        val wantPreview = if (ext in DovetGuards.TEXT_PREVIEW_EXTS) MAX_TEXT_PREVIEW_BYTES else 0
        destFile.parentFile?.mkdirs()
        val tmp = File(destFile.parentFile, "${destFile.name}.dovet.tmp-${System.nanoTime()}")
        var fos: FileOutputStream? = null
        val dl = try {
            DovetHttpTransport.streamToOutput(
                urlStr = "$base/file/$encCache/$encName",
                headers = buildHeaders(cfg.authCode, cfg.senderId, cfg.senderName),
                maxBytes = MAX_FILE_BYTES,
                previewLimitBytes = wantPreview,
            ) { _, _ ->
                FileOutputStream(tmp).also { fos = it }
            }
        } finally {
            runCatching { fos?.close() }
        }
        if (!dl.ok) {
            runCatching { tmp.delete() }
            if (dl.status == 413) return errorResult(413, "DOVET_FILE_TOO_LARGE", "下载文件超过 256 MB 限制。")
            return mapUpstreamError(DovetHttpTransport.RawHttpResp(false, dl.status, "", dl.errorMessage), "从 Dovet 下载文件失败")
        }
        if (Files.isSymbolicLink(destFile.toPath())) {
            runCatching { tmp.delete() }
            return errorResult(403, "DOVET_SYMLINK_ESCAPE", "目标路径为符号链接，已拒绝覆盖写入。")
        }
        runCatching {
            Files.move(tmp.toPath(), destFile.toPath(), StandardCopyOption.REPLACE_EXISTING)
        }.onFailure {
            if (Files.isSymbolicLink(destFile.toPath())) {
                runCatching { tmp.delete() }
                return errorResult(403, "DOVET_SYMLINK_ESCAPE", "目标路径为符号链接，已拒绝覆盖写入。")
            }
            tmp.inputStream().use { ins -> destFile.outputStream().use { outs -> ins.copyTo(outs, DovetGuards.STREAM_CHUNK_BYTES) } }
            runCatching { tmp.delete() }
        }
        val relSaved = destFile.relativeTo(rootCanon).path.replace('\\', '/')
        val textPreview = if (wantPreview > 0 && dl.previewBytes.isNotEmpty()) {
            String(dl.previewBytes, StandardCharsets.UTF_8)
        } else {
            null
        }
        val payload = buildJsonObject {
            put("ok", true)
            put("room", targetRoom)
            put("messageId", messageId)
            put("fileName", safeName)
            put("relativePath", relSaved)
            put("savedPath", relSaved)
            put("bytesWritten", dl.bytesWritten)
            put("mimeHint", DovetGuards.mimeHintForName(safeName))
            if (textPreview != null) {
                put("textPreview", textPreview)
                put("textTruncated", dl.bytesWritten > MAX_TEXT_PREVIEW_BYTES.toLong())
            }
        }.toString()
        return CallResult(true, 200, payload)
    }

    internal fun streamProxyFile(
        cache: String,
        rawFileName: String,
        maxBytes: Long = MAX_FILE_BYTES,
        suppressPostOpenErrors: Boolean = true,
        openHttpSink: (safeName: String, contentType: String, contentLength: Long) -> OutputStream,
    ): CallResult? {
        val cfg = getConfig()
        if (!cfg.enabled) return disabledError()
        val base = resolveValidatedBaseUrl(cfg.effectiveServerUrl()).getOrElse { return urlErrorResult(it) }
        val normCache = cache.trim().lowercase()
        if (!DovetGuards.CACHE_UUID_RE.matches(normCache)) {
            return errorResult(400, "DOVET_INVALID_CACHE_ID", "无效的文件缓存标识。")
        }
        val safeName = DovetGuards.sanitizeFileName(rawFileName.ifBlank { "$normCache.bin" })
        val encName = URLEncoder.encode(safeName, StandardCharsets.UTF_8.name()).replace("+", "%20")
        var sinkOpened = false
        val dl = DovetHttpTransport.streamToOutput(
            urlStr = "$base/file/$normCache/$encName",
            headers = buildHeaders(cfg.authCode, cfg.senderId, cfg.senderName),
            maxBytes = maxBytes,
        ) { rawCt, contentLen ->
            val ct = rawCt?.takeIf { it.isNotBlank() } ?: DovetGuards.mimeHintForName(safeName)
            val sink = openHttpSink(safeName, ct, contentLen)
            sinkOpened = true
            sink
        }
        if (dl.ok || (suppressPostOpenErrors && sinkOpened)) return null
        if (dl.status == 413) {
            val limitMb = (maxBytes / (1024L * 1024L)).coerceAtLeast(1L)
            return errorResult(413, "DOVET_FILE_TOO_LARGE", "文件超过 $limitMb MB 限制。")
        }
        return mapUpstreamError(DovetHttpTransport.RawHttpResp(false, dl.status, "", dl.errorMessage), "从 Dovet 拉取文件失败")
    }

    fun downloadFileBytes(cache: String, rawFileName: String): BinaryDownloadResult {
        var resolvedName = ""
        var resolvedType = "application/octet-stream"
        val out = ByteArrayOutputStream()
        val err = streamProxyFile(
            cache = cache,
            rawFileName = rawFileName,
            maxBytes = MAX_IN_MEMORY_DOWNLOAD_BYTES,
            suppressPostOpenErrors = false,
        ) { safeName, ct, _ ->
            resolvedName = safeName
            resolvedType = ct
            out
        }
        if (err != null) {
            return BinaryDownloadResult(false, err.status, ByteArray(0), "application/json", resolvedName, err.bodyJson)
        }
        return BinaryDownloadResult(true, 200, out.toByteArray(), resolvedType, resolvedName)
    }

    fun revokeMessage(id: Int, room: String? = null): CallResult {
        val cfg = getConfig()
        if (!cfg.enabled) return disabledError()
        val base = resolveValidatedBaseUrl(cfg.effectiveServerUrl()).getOrElse { return urlErrorResult(it) }
        val targetRoom = DovetGuards.normalizeRoom(room, cfg.defaultRoom)
            ?: return errorResult(400, "DOVET_INVALID_ROOM", "房间标识格式无效。")
        val resp = httpRequest(
            "DELETE",
            DovetGuards.withRoom(base, "/revoke/$id", targetRoom),
            headers = buildHeaders(cfg.authCode, cfg.senderId, cfg.senderName),
        )
        val (_, envErr) = parseEnvelope(resp, "撤回 Dovet 消息失败")
        if (envErr != null) return envErr
        return CallResult(
            true,
            200,
            buildJsonObject { put("ok", true); put("revoked", true); put("id", id); put("room", targetRoom) }.toString(),
        )
    }

    private fun resolveValidatedBaseUrl(rawUrl: String): Result<String> = runCatching {
        val norm = DovetGuards.validateServerUrl(rawUrl)
        if (norm.isBlank()) throw DovetGuards.DovetUrlException("DOVET_NOT_CONFIGURED", "尚未配置 Dovet 中转服务地址。")
        norm
    }

    private fun urlErrorResult(err: Throwable): CallResult =
        if (err is DovetGuards.DovetUrlException) errorResult(400, err.code, err.message)
        else errorResult(400, "DOVET_INVALID_URL", err.message ?: "Dovet 服务地址无效。")

    private fun parseEnvelope(resp: DovetHttpTransport.RawHttpResp, fallback: String): Pair<JsonObject?, CallResult?> {
        val (obj, err) = DovetHttpTransport.parseEnvelope(json, resp, fallback)
        return obj to err?.let { (st, body) -> CallResult(false, st, body) }
    }

    private fun builtinChannelsJson(): JsonArray = DovetHttpTransport.builtinChannelsJson(DEFAULT_ROOM)

    private fun httpRequest(
        method: String,
        urlStr: String,
        headers: Map<String, String> = emptyMap(),
        bodyBytes: ByteArray? = null,
    ): DovetHttpTransport.RawHttpResp = DovetHttpTransport.requestText(method, urlStr, headers, bodyBytes)

    private fun buildHeaders(
        authCode: String,
        senderId: String,
        senderName: String,
        contentType: String? = null,
        metaJson: String? = null,
    ): Map<String, String> = DovetHttpTransport.buildHeaders(authCode, senderId, senderName, contentType, metaJson)

    private fun mapUpstreamError(resp: DovetHttpTransport.RawHttpResp, fallback: String): CallResult {
        val (st, body) = DovetHttpTransport.mapUpstreamErrorPair(resp, fallback)
        return CallResult(false, st, body)
    }

    private fun disabledError(): CallResult =
        errorResult(409, "DOVET_PLUGIN_DISABLED", "Dovet 插件未启用。")

    private fun errorResult(status: Int, code: String, message: String): CallResult =
        CallResult(false, status, DovetHttpTransport.errorBody(code, message))

    companion object {
        const val DEFAULT_SERVER_URL = ""
        const val DEFAULT_ROOM = "osmat"
        const val DEFAULT_SENDER_ID = "osmat"
        const val DEFAULT_SENDER_NAME = "Osma"
        private const val CHUNK_SIZE_BYTES = 2 * 1024 * 1024
        private const val MAX_FILE_BYTES = 256L * 1024L * 1024L
        private const val MAX_IN_MEMORY_DOWNLOAD_BYTES = 32L * 1024L * 1024L
        private const val MAX_TEXT_PREVIEW_BYTES = 32 * 1024

        private const val KEY_ENABLED = "dovet_plugin_enabled"
        private const val KEY_SERVER_URL = "dovet_plugin_server_url"
        private const val KEY_AUTH_CODE = "dovet_plugin_auth_code"
        private const val KEY_DEFAULT_ROOM = "dovet_plugin_default_room"
        private const val KEY_SENDER_ID = "dovet_plugin_sender_id"
        private const val KEY_SENDER_NAME = "dovet_plugin_sender_name"
        private const val KEY_ENABLE_AGENT_TOOLS = "dovet_plugin_enable_agent_tools"
        private const val KEY_NOTIFY_ON_DELIVER = "dovet_plugin_notify_on_deliver"

        fun normalizeBaseUrl(raw: String): String = DovetGuards.normalizeBaseUrl(raw)
        fun normalizeRoom(raw: String?, fallback: String): String? = DovetGuards.normalizeRoom(raw, fallback)
        fun normalizeSenderId(raw: String?): String = DovetGuards.normalizeSenderId(raw, DEFAULT_SENDER_ID)
        fun checkOutboundPathSafety(relPath: String): String? = DovetGuards.checkOutboundPathSafety(relPath)
        fun checkDeliverableQuality(relPath: String): String? = DovetGuards.checkDeliverableQuality(relPath)
    }
}
