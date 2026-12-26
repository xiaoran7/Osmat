package dev.tanner.osmat.dovet

import dev.tanner.osmat.keepalive.arrOrNull
import dev.tanner.osmat.keepalive.intOrNull
import dev.tanner.osmat.keepalive.objOrNull
import dev.tanner.osmat.keepalive.parseObjectOrNull
import dev.tanner.osmat.keepalive.strOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.concurrent.CompletableFuture

/**
 * Bounded TTL in-flight & completed receipt deduplicator for Android Edge Dovet sends.
 * Keys entries by `(serverUrl, room, operation, clientMessageId)` and reconciles uncertain
 * upstream failures via recent room messages before re-sending.
 * Author: Tanner
 */
internal class DovetSendDeduplicator(
    private val ttlMs: Long = DEFAULT_TTL_MS,
    private val maxEntries: Int = DEFAULT_MAX_ENTRIES,
    private val clockMs: () -> Long = System::currentTimeMillis,
) {
    data class Key(
        val serverUrl: String,
        val room: String,
        val operation: String,
        val clientMessageId: String,
    )

    private data class Completed(
        val result: DovetGatewayClient.CallResult,
        val expiresAt: Long,
    )

    private val lock = Any()
    private val completed = LinkedHashMap<Key, Completed>(32, 0.75f, true)
    private val inFlight = HashMap<Key, CompletableFuture<DovetGatewayClient.CallResult>>()
    private val uncertain = LinkedHashMap<Key, Long>(32, 0.75f, true)

    fun execute(
        key: Key,
        reconcile: (() -> DovetGatewayClient.CallResult?)? = null,
        action: () -> DovetGatewayClient.CallResult,
    ): DovetGatewayClient.CallResult {
        var existingFuture: CompletableFuture<DovetGatewayClient.CallResult>? = null
        var ownFuture: CompletableFuture<DovetGatewayClient.CallResult>? = null
        var shouldReconcile = false

        synchronized(lock) {
            val now = clockMs()
            pruneLocked(now)
            val cached = completed[key]
            if (cached != null && cached.expiresAt > now) {
                return cached.result
            }
            val active = inFlight[key]
            if (active != null) {
                existingFuture = active
            } else {
                shouldReconcile = reconcile != null && (uncertain[key] ?: 0L) > now
                val created = CompletableFuture<DovetGatewayClient.CallResult>()
                ownFuture = created
                inFlight[key] = created
            }
        }

        val pending = existingFuture
        if (pending != null) {
            return pending.join()
        }

        val future = ownFuture!!
        try {
            val reconciled = if (shouldReconcile) reconcile?.invoke() else null
            val result = reconciled ?: action()
            synchronized(lock) {
                val now = clockMs()
                if (result.ok) {
                    uncertain.remove(key)
                    completed[key] = Completed(result, now + ttlMs)
                } else if (reconciled != null || isUncertainStatus(result.status)) {
                    uncertain[key] = now + ttlMs
                }
                pruneLocked(now)
                inFlight.remove(key, future)
            }
            future.complete(result)
            return result
        } catch (err: Throwable) {
            synchronized(lock) {
                val now = clockMs()
                uncertain[key] = now + ttlMs
                pruneLocked(now)
                inFlight.remove(key, future)
            }
            future.completeExceptionally(err)
            throw err
        }
    }

    private fun pruneLocked(now: Long) {
        val compIt = completed.entries.iterator()
        while (compIt.hasNext()) {
            if (compIt.next().value.expiresAt <= now) compIt.remove()
        }
        while (completed.size > maxEntries) {
            val first = completed.entries.iterator().next().key
            completed.remove(first)
        }
        val uncIt = uncertain.entries.iterator()
        while (uncIt.hasNext()) {
            if (uncIt.next().value <= now) uncIt.remove()
        }
        while (uncertain.size > maxEntries) {
            val first = uncertain.entries.iterator().next().key
            uncertain.remove(first)
        }
    }

    fun executeWithInboxReconcile(
        key: Key,
        json: Json,
        expectedType: String,
        targetRoom: String,
        fallbackSender: String,
        fallbackSenderName: String,
        extraTextMsgId: Int? = null,
        fetchInbox: () -> DovetGatewayClient.CallResult,
        action: () -> DovetGatewayClient.CallResult,
    ): DovetGatewayClient.CallResult = execute(
        key = key,
        reconcile = {
            reconcileFromInbox(
                json, fetchInbox(), expectedType, key.clientMessageId, targetRoom, fallbackSender, fallbackSenderName, extraTextMsgId,
            )
        },
        action = action,
    )

    companion object {
        private const val DEFAULT_TTL_MS = 5 * 60_000L
        private const val DEFAULT_MAX_ENTRIES = 512
        private const val MAX_KEY_LEN = 128
        private const val HEX = "0123456789abcdef"

        fun buildDeliveryMetaJson(
            summary: String,
            workspaceName: String? = null,
            clientMessageId: String? = null,
        ): String = buildJsonObject {
            put("kind", "delivery")
            put("source", "osmat-android")
            if (!workspaceName.isNullOrBlank()) put("workspace", workspaceName)
            if (summary.isNotEmpty()) put("summary", summary)
            if (!clientMessageId.isNullOrBlank()) put("clientMessageId", clientMessageId)
        }.toString()

        fun buildTextDeliverPayload(
            room: String,
            sender: String,
            senderName: String,
            textMessageId: Int?,
            textUrl: String?,
        ): String = buildJsonObject {
            put("ok", true)
            put("room", room)
            put("sender", sender)
            put("senderName", senderName)
            textMessageId?.let { put("textMessageId", it) }
            textUrl?.let { put("textUrl", it); put("url", it) }
        }.toString()

        fun normalizeClientMessageId(raw: String?): String? {
            val cleaned = raw?.trim().orEmpty()
            if (cleaned.isEmpty() || cleaned.length > MAX_KEY_LEN) return null
            if (cleaned.any { it.code < 0x20 || it.code == 0x7f }) return null
            return cleaned
        }

        fun derivePartClientMessageId(baseId: String, suffix: String): String {
            if (baseId.length + suffix.length <= MAX_KEY_LEN) return "$baseId$suffix"
            val hashBytes = MessageDigest.getInstance("SHA-256").digest(baseId.toByteArray(StandardCharsets.UTF_8))
            val digest = buildString(16) {
                for (i in 0 until 8) {
                    val v = hashBytes[i].toInt() and 0xff
                    append(HEX[v ushr 4])
                    append(HEX[v and 0x0f])
                }
            }
            val prefixBudget = (MAX_KEY_LEN - suffix.length - 1 - digest.length).coerceAtLeast(1)
            return "${baseId.take(prefixBudget)}~$digest$suffix"
        }

        private fun isUncertainStatus(status: Int): Boolean = status >= 500 || status == 408 || status == 0

        private fun buildReconcileFailedResult(
            status: Int,
            detail: String?,
            extraTextMsgId: Int? = null,
        ): DovetGatewayClient.CallResult {
            val resolvedStatus = if (status in 400..599) status else 503
            val message = if (!detail.isNullOrBlank()) {
                "无法确认 Dovet 投递状态（对账失败），请稍后重试：$detail"
            } else {
                "无法确认 Dovet 投递状态（对账失败），请稍后重试。"
            }
            val payload = buildJsonObject {
                put("ok", false)
                put("code", "DOVET_RECONCILE_FAILED")
                put("error", "DOVET_RECONCILE_FAILED")
                put("message", message)
                extraTextMsgId?.let { put("textMessageId", it) }
            }.toString()
            return DovetGatewayClient.CallResult(false, resolvedStatus, payload)
        }

        fun reconcileFromInbox(
            json: Json,
            inboxRes: DovetGatewayClient.CallResult,
            expectedType: String,
            clientMessageId: String,
            targetRoom: String,
            fallbackSender: String,
            fallbackSenderName: String,
            extraTextMsgId: Int? = null,
        ): DovetGatewayClient.CallResult? {
            if (!inboxRes.ok) {
                val detail = json.parseObjectOrNull(inboxRes.bodyJson)?.get("message").strOrNull()
                    ?: if (inboxRes.status > 0) "HTTP ${inboxRes.status}" else null
                return buildReconcileFailedResult(inboxRes.status, detail, extraTextMsgId)
            }
            val items = json.parseObjectOrNull(inboxRes.bodyJson)?.get("items").arrOrNull()
                ?: return buildReconcileFailedResult(503, "收件箱响应缺少有效的 items 列表", extraTextMsgId)
            val match = items.firstOrNull { el ->
                val obj = el.objOrNull() ?: return@firstOrNull false
                obj["type"].strOrNull() == expectedType &&
                    obj["meta"].objOrNull()?.get("clientMessageId").strOrNull() == clientMessageId
            }?.objOrNull() ?: return null

            val id = match["id"].intOrNull()
                ?: return buildReconcileFailedResult(503, "收件箱匹配消息缺少有效 id", extraTextMsgId)
            val sender = match["sender"].strOrNull()?.ifBlank { fallbackSender } ?: fallbackSender
            val senderName = match["senderName"].strOrNull()?.ifBlank { fallbackSenderName } ?: fallbackSenderName
            val payload = buildJsonObject {
                put("ok", true)
                put("room", match["room"].strOrNull() ?: targetRoom)
                put("sender", sender)
                put("senderName", senderName)
                if (expectedType == "file") {
                    extraTextMsgId?.let { put("textMessageId", it) }
                    put("fileMessageId", id)
                    match["name"].strOrNull()?.let { put("fileName", it) }
                    match["size"].intOrNull()?.let { put("fileSize", it) }
                    match["cache"].strOrNull()?.let { put("cache", it) }
                    match["fileUrl"].strOrNull()?.let { put("fileUrl", it) }
                } else {
                    put("textMessageId", id)
                }
            }.toString()
            return DovetGatewayClient.CallResult(true, 200, payload)
        }

        fun attachPartialTextReceipt(
            json: Json,
            errorBodyJson: String,
            textMessageId: Int,
            textUrl: String?,
        ): String {
            val parsed = json.parseObjectOrNull(errorBodyJson)
            return buildJsonObject {
                if (parsed != null) {
                    for ((k, v) in parsed) put(k, v)
                } else {
                    put("ok", false)
                    put("code", "DOVET_UPLOAD_FAILED")
                    put("error", "文件上传失败")
                    put("message", "文件上传失败")
                }
                put("textMessageId", textMessageId)
                if (!textUrl.isNullOrBlank()) put("textUrl", textUrl)
            }.toString()
        }
    }
}
