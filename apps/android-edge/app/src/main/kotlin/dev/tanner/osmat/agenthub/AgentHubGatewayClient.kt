package dev.tanner.osmat.agenthub

import dev.tanner.osmat.keepalive.HttpOriginGuard
import dev.tanner.osmat.keepalive.LoopbackHttpCodec
import dev.tanner.osmat.keepalive.LoopbackHttpSupport
import dev.tanner.osmat.keepalive.parseObjectOrNull
import dev.tanner.osmat.keepalive.strOrNull
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.BufferedInputStream
import java.io.IOException
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URI
import java.nio.charset.StandardCharsets
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ThreadLocalRandom
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * Direct Remote v3 HTTP + SSE Gateway Client for existing AgentHub (`xiaoran7/agenthub` v2.8.12+, MIT).
 *
 * Author: Tanner
 *
 * Speaks the exact production AgentHub Gateway contract without re-implementing a duplicate AgentHub:
 * - `POST /v1/auth/login` (`__Host-agent_pulse_session` / `agent_pulse_session` cookie extraction)
 * - Bearer token, session cookie, and optional Cloudflare Access Service Token headers
 * - HTTPS enforcement for public hosts (plain HTTP allowed strictly for loopback / LAN / Tailnet)
 * - Direct pass-through for `/v3/remote/...` JSON & `/v3/remote/stream` SSE endpoints
 */
class AgentHubGatewayClient(
    private val configStore: SecureConfigStore,
    private val json: Json = Json { ignoreUnknownKeys = true },
    private val onFcmSyncStateChanged: ((Boolean) -> Unit)? = null,
    internal val openConnection: (String) -> HttpURLConnection = { URI(it).toURL().openConnection() as HttpURLConnection },
) {
    @Volatile internal var ssePreHeaderTimeoutMs: Long = SSE_PRE_HEADER_READ_TIMEOUT_MS.toLong()
    @Volatile internal var loginReadTimeoutMs: Int = READ_TIMEOUT_MS
    @Volatile internal var maxResponseBytes: Int = AgentHubHttpCancelSupport.DEFAULT_MAX_RESPONSE_BYTES

    data class GatewayCallResult(
        val ok: Boolean,
        val status: Int,
        val bodyJson: String,
        val retryAfter: String? = null,
    )

    data class ValidatedEndpoint(
        val baseUrl: String,
        val isHttps: Boolean,
    )

    private val inFlightGets = ConcurrentHashMap<String, CompletableFuture<GatewayCallResult>>()
    private val activeSseConnections = ActiveSseConnectionRegistry()
    private val activeGetConnections = ActiveSseConnectionRegistry()
    private val accountGeneration = AtomicLong(0L)
    private var loginSequence = 0L

    fun disconnectActiveSseStreams(): Int = activeSseConnections.disconnectAll()

    fun invalidateActiveTransport(accountSwitch: Boolean = false): Int {
        if (accountSwitch) {
            synchronized(this) {
                loginSequence++
                accountGeneration.incrementAndGet()
            }
        }
        val sseClosed = activeSseConnections.disconnectAll()
        val getsClosed = activeGetConnections.disconnectAll()
        AgentHubHttpCancelSupport.abortInFlightGets(inFlightGets)
        return sseClosed + getsClosed
    }

    internal fun activeSseStreamCount(): Int = activeSseConnections.activeCount

    internal fun currentAccountGeneration(): Long = accountGeneration.get()

    fun statusJson(): JsonObject = statusProbeResult().body

    internal fun statusProbeResult(): AgentHubStatusProbe.StatusProbeResult =
        AgentHubStatusProbe.probe(configStore, json, accountGenerationProvider = { accountGeneration.get() }) { path, timeoutMs, isCancelled, onAbortableConnection ->
            proxyJson(
                "GET",
                path,
                null,
                readTimeoutMs = timeoutMs,
                isCancelled = isCancelled,
                onAbortableConnection = onAbortableConnection,
                allowRetry = false,
            )
        }

    fun login(
        baseUrlOverride: String? = null,
        email: String,
        password: String,
        cfClientId: String? = null,
        cfClientSecret: String? = null,
        beforeSave: ((SecureConfigStore.AgentHubGatewayConfig) -> Unit)? = null,
    ): GatewayCallResult {
        val attempt = synchronized(this) { ++loginSequence }
        val existing = configStore.getAgentHubConfig()
        val rawUrl = baseUrlOverride?.trim()?.takeIf { it.isNotEmpty() } ?: existing.baseUrl
        val validated = validateBaseUrl(rawUrl)
            ?: return GatewayCallResult(
                ok = false,
                status = if (rawUrl.isBlank()) 503 else 400,
                bodyJson = buildJsonObject {
                    put("ok", false)
                    put("error", if (rawUrl.isBlank()) "AGENTHUB_NOT_CONFIGURED" else "AGENTHUB_INVALID_OR_INSECURE_URL")
                    put("message", "Configure a valid HTTPS (or LAN/Tailnet HTTP) AgentHub Gateway URL first.")
                }.toString(),
            )

        val cleanEmail = email.trim()
        if (cleanEmail.isEmpty() || password.isEmpty()) {
            return GatewayCallResult(
                ok = false,
                status = 400,
                bodyJson = """{"ok":false,"error":"INVALID_CREDENTIALS","message":"Email and password are required."}""",
            )
        }

        val payload = buildJsonObject {
            put("email", cleanEmail)
            put("password", password)
        }.toString()

        val explicitOverride = baseUrlOverride?.trim()?.takeIf { it.isNotEmpty() }
        val sameOriginAsStored = explicitOverride == null ||
            HttpOriginGuard.isSameOrigin(validated.baseUrl, existing.baseUrl)
        val effCfId = cfClientId?.trim()?.takeIf { it.isNotEmpty() }
            ?: if (sameOriginAsStored) existing.cfClientId else ""
        val effCfSecret = cfClientSecret?.trim()
            ?.takeIf { it.isNotEmpty() && !LoopbackHttpSupport.isMaskedSecretPlaceholder(it) }
            ?: if (sameOriginAsStored) existing.cfClientSecret else ""

        val loginUrl = "${validated.baseUrl}/v1/auth/login"
        var conn: HttpURLConnection? = null
        var shouldDisconnect = false
        return try {
            conn = openConnection(loginUrl).apply {
                requestMethod = "POST"
                instanceFollowRedirects = false
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = loginReadTimeoutMs
                doOutput = true
                setRequestProperty("Accept", "application/json")
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                if (validated.isHttps && effCfId.isNotBlank() && effCfSecret.isNotBlank()) {
                    setRequestProperty("CF-Access-Client-Id", effCfId)
                    setRequestProperty("CF-Access-Client-Secret", effCfSecret)
                }
            }
            conn.outputStream.use { it.write(payload.toByteArray(StandardCharsets.UTF_8)) }
            val code = readValidResponseCode(conn)
            if (code in 300..399) {
                shouldDisconnect = true
                return GatewayCallResult(
                    ok = false,
                    status = 502,
                    bodyJson = """{"ok":false,"error":"AGENTHUB_REDIRECT_BLOCKED","code":"AGENTHUB_REDIRECT_BLOCKED","message":"Upstream AgentHub redirect blocked."}""",
                )
            }
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val loginMaxBytes = minOf(maxResponseBytes, AgentHubHttpCancelSupport.DEFAULT_MAX_LOGIN_RESPONSE_BYTES)
            val bodyText = AgentHubHttpCancelSupport.readTextWithCancel(stream, null, conn, loginReadTimeoutMs.toLong(), loginMaxBytes)

            if (code !in 200..299) {
                shouldDisconnect = true
                return GatewayCallResult(
                    ok = false,
                    status = code,
                    bodyJson = wrapJsonOrError(bodyText, false, "HTTP_$code"),
                    retryAfter = RetryAfterHeaderCodec.extractSanitized(conn, code),
                )
            }

            val setCookies = conn.headerFields.entries
                .filter { (k, _) -> k != null && k.equals("Set-Cookie", ignoreCase = true) }
                .flatMap { it.value }

            val cookie = extractSessionCookie(setCookies, validated.isHttps)
            val parsedLogin = json.parseObjectOrNull(bodyText)
            val bodyToken = parsedLogin?.get("token").strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                ?: parsedLogin?.get("accessToken").strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                ?: parsedLogin?.get("access_token").strOrNull()?.trim()?.takeIf { it.isNotEmpty() }

            if (cookie == null && bodyToken == null) {
                return GatewayCallResult(
                    ok = false,
                    status = 502,
                    bodyJson = """{"ok":false,"error":"MISSING_SESSION_COOKIE","message":"AgentHub login succeeded without session cookie or token."}""",
                )
            }

            val nextConfig = SecureConfigStore.AgentHubGatewayConfig(
                baseUrl = validated.baseUrl,
                token = if (cookie != null) "" else bodyToken.orEmpty(),
                cookie = cookie.orEmpty(),
                cfClientId = effCfId,
                cfClientSecret = effCfSecret,
            )
            synchronized(this) {
                if (attempt != loginSequence) {
                    return GatewayCallResult(false, 409, """{"ok":false,"error":"LOGIN_SUPERSEDED","message":"登录已被后续操作取代。"}""")
                }
                beforeSave?.invoke(nextConfig)
                configStore.saveAgentHubConfig(
                    baseUrl = validated.baseUrl,
                    token = if (cookie != null) null else bodyToken,
                    cookie = cookie,
                    cfClientId = effCfId.ifBlank { null },
                    cfClientSecret = effCfSecret.ifBlank { null },
                )
                invalidateActiveTransport(accountSwitch = true)
            }
            GatewayCallResult(
                ok = true,
                status = 200,
                bodyJson = buildJsonObject {
                    put("ok", true)
                    put("authenticated", true)
                    put("baseUrl", validated.baseUrl)
                    put("email", cleanEmail)
                }.toString(),
            )
        } catch (e: Exception) {
            shouldDisconnect = true
            val (causeCode, msg) = LoopbackHttpSupport.classifyNetworkFailure(e, loginUrl, "AgentHub 登录")
            GatewayCallResult(
                ok = false,
                status = 502,
                bodyJson = buildJsonObject {
                    put("ok", false)
                    put("error", "AGENTHUB_UNREACHABLE")
                    put("causeCode", causeCode)
                    put("message", msg)
                }.toString(),
            )
        } finally {
            if (shouldDisconnect) runCatching { conn?.disconnect() }
        }
    }

    @Synchronized
    fun logout() {
        loginSequence++
        configStore.saveAgentHubConfig(clearAuth = true)
        invalidateActiveTransport(accountSwitch = true)
    }

    fun proxyJson(
        method: String,
        pathWithQuery: String,
        requestBody: String?,
        readTimeoutMs: Int = READ_TIMEOUT_MS,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
        allowRetry: Boolean = true,
        expectedAccountGen: Long? = null,
    ): GatewayCallResult {
        if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled)) return AgentHubHttpCancelSupport.clientAbortedResult(preSend = true)
        val requestAccountGen = expectedAccountGen ?: accountGeneration.get()
        if (accountGeneration.get() != requestAccountGen) return AgentHubHttpCancelSupport.clientAbortedResult(preSend = true)
        val requestTransportGen = activeGetConnections.currentGeneration()
        val cfg = configStore.getAgentHubConfig()
        val validated = validateBaseUrl(cfg.baseUrl)
            ?: return GatewayCallResult(
                ok = false,
                status = if (cfg.baseUrl.isBlank()) 503 else 400,
                bodyJson = buildJsonObject {
                    put("ok", false)
                    put("error", if (cfg.baseUrl.isBlank()) "AGENTHUB_NOT_CONFIGURED" else "AGENTHUB_INVALID_OR_INSECURE_URL")
                    put("message", "AgentHub Gateway URL is not configured or uses insecure HTTP on a public host.")
                }.toString(),
            )

        val rawWithSlash = if (pathWithQuery.startsWith("/")) pathWithQuery else "/$pathWithQuery"
        val qIdx = rawWithSlash.indexOf('?')
        val pathPart = if (qIdx >= 0) rawWithSlash.substring(0, qIdx) else rawWithSlash
        val strippedQuery = if (qIdx >= 0) LoopbackHttpCodec.stripQueryParam(rawWithSlash.substring(qIdx + 1), "osmat_token") else ""
        val querySuffix = if (strippedQuery.isNotEmpty()) "?$strippedQuery" else ""
        val normalizedPath = normalizeRemoteV3Path(pathPart)
            ?: return GatewayCallResult(
                ok = false,
                status = 400,
                bodyJson = """{"ok":false,"error":"INVALID_REMOTE_PATH","message":"Path traversal outside /v3/remote/ is forbidden."}""",
            )
        val upperMethod = method.uppercase()
        if (upperMethod == "PATCH") {
            return GatewayCallResult(
                ok = false,
                status = 501,
                bodyJson = """{"ok":false,"error":"METHOD_NOT_SUPPORTED","message":"Android HttpURLConnection loopback proxy does not support HTTP PATCH."}""",
            )
        }
        val targetUrl = "${validated.baseUrl}$normalizedPath$querySuffix"
        val effectiveReadTimeout = if (readTimeoutMs == READ_TIMEOUT_MS && isLargeReadEndpoint(normalizedPath)) {
            LARGE_READ_TIMEOUT_MS
        } else {
            readTimeoutMs.coerceAtLeast(1_000)
        }
        val isLongPoll = querySuffix.contains("wait_ms=", ignoreCase = true)
        val effectiveAllowRetry = allowRetry && upperMethod == "GET" && !isLongPoll
        val coalesce = effectiveAllowRetry &&
            readTimeoutMs == READ_TIMEOUT_MS &&
            isCancelled == null &&
            onAbortableConnection == null &&
            isCoalesceableReadPath(normalizedPath)
        if (!coalesce) {
            return executeProxyJson(
                upperMethod, normalizedPath, targetUrl, requestBody, validated, cfg,
                effectiveReadTimeout, effectiveAllowRetry, requestAccountGen, requestTransportGen, isCancelled, onAbortableConnection,
            )
        }

        val flightKey = buildFlightKey(targetUrl, cfg, requestTransportGen, requestAccountGen)
        val created = CompletableFuture<GatewayCallResult>()
        val existing = inFlightGets.putIfAbsent(flightKey, created)
        if (existing != null) {
            return runCatching { existing.get() }.getOrElse {
                if (accountGeneration.get() != requestAccountGen || !activeGetConnections.isGenerationCurrent(requestTransportGen)) {
                    AgentHubHttpCancelSupport.clientAbortedResult()
                } else {
                    executeProxyJson(
                        upperMethod, normalizedPath, targetUrl, requestBody, validated, cfg,
                        effectiveReadTimeout, effectiveAllowRetry, requestAccountGen, requestTransportGen, isCancelled, onAbortableConnection,
                    )
                }
            }
        }
        return try {
            val result = executeProxyJson(
                upperMethod, normalizedPath, targetUrl, requestBody, validated, cfg,
                effectiveReadTimeout, effectiveAllowRetry, requestAccountGen, requestTransportGen, isCancelled, onAbortableConnection,
            )
            if (created.complete(result)) result else created.getNow(AgentHubHttpCancelSupport.clientAbortedResult())
        } catch (t: Throwable) {
            created.completeExceptionally(t)
            throw t
        } finally {
            inFlightGets.remove(flightKey, created)
        }
    }

    private fun executeProxyJson(
        upperMethod: String,
        normalizedPath: String,
        targetUrl: String,
        requestBody: String?,
        validated: ValidatedEndpoint,
        cfg: SecureConfigStore.AgentHubGatewayConfig,
        effectiveReadTimeout: Int,
        allowRetry: Boolean,
        requestAccountGen: Long,
        requestTransportGen: Long,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): GatewayCallResult {
        val effectiveCancelled = AgentHubHttpCancelSupport.effectiveCancelCheck(
            upperMethod, isCancelled, activeGetConnections, requestTransportGen, accountGeneration::get, requestAccountGen,
        )
        val maxAttempts = if (allowRetry) MAX_IDEMPOTENT_GET_ATTEMPTS else 1
        var lastResult: GatewayCallResult? = null
        var lastError: Exception? = null
        var nextRetryDelayMs = 0L

        for (attempt in 0 until maxAttempts) {
            if (AgentHubHttpCancelSupport.isRequestCancelled(effectiveCancelled)) return AgentHubHttpCancelSupport.clientAbortedResult(preSend = true)
            if (attempt > 0 && nextRetryDelayMs > 0L) {
                if (!AgentHubHttpCancelSupport.sleepWithCancel(nextRetryDelayMs, effectiveCancelled)) {
                    return AgentHubHttpCancelSupport.clientAbortedResult(preSend = true)
                }
                nextRetryDelayMs = 0L
            }
            var conn: HttpURLConnection? = null
            var shouldDisconnect = false
            val abortedByHook = AtomicBoolean(false)
            try {
                conn = openConnection(targetUrl).apply {
                    requestMethod = upperMethod
                    instanceFollowRedirects = false
                    connectTimeout = minOf(CONNECT_TIMEOUT_MS, effectiveReadTimeout)
                    readTimeout = effectiveReadTimeout
                    setRequestProperty("Accept", "application/json")
                    if (attempt > 0) setRequestProperty("Connection", "close")
                    attachCredentials(this, validated.isHttps, cfg)
                    if (requestBody != null && (upperMethod == "POST" || upperMethod == "PUT")) {
                        doOutput = true
                        setRequestProperty("Content-Type", "application/json; charset=utf-8")
                    }
                }
                if (!AgentHubHttpCancelSupport.registerGetAndAbortHook(
                        upperMethod, conn, activeGetConnections, requestTransportGen, effectiveCancelled, onAbortableConnection, abortedByHook,
                    )
                ) {
                    shouldDisconnect = true
                    return AgentHubHttpCancelSupport.clientAbortedResult(preSend = true)
                }
                if (conn.doOutput && requestBody != null &&
                    !AgentHubHttpCancelSupport.writeBodyIfNotCancelled(conn, requestBody, effectiveCancelled, abortedByHook)
                ) {
                    shouldDisconnect = true
                    return AgentHubHttpCancelSupport.clientAbortedResult(preSend = true)
                }
                val code = readValidResponseCode(conn)
                if (code in 300..399) {
                    shouldDisconnect = true
                    return GatewayCallResult(
                        ok = false,
                        status = 502,
                        bodyJson = """{"ok":false,"error":"AGENTHUB_REDIRECT_BLOCKED","code":"AGENTHUB_REDIRECT_BLOCKED","message":"Upstream AgentHub redirect blocked."}""",
                    )
                }
                val stream = if (code in 200..299) conn.inputStream else conn.errorStream
                val bodyText = AgentHubHttpCancelSupport.readTextWithCancel(
                    stream, effectiveCancelled, conn, effectiveReadTimeout.toLong(), maxResponseBytes,
                )
                val contentType = conn.contentType
                val rawRetryAfter = RetryAfterHeaderCodec.readRawHeader(conn, code)
                val safeRetryAfter = RetryAfterHeaderCodec.sanitize(rawRetryAfter)
                val res = AgentHubResponseValidator.validateJsonResponse(code, bodyText, contentType, json).let {
                    if (safeRetryAfter != null && (it.status == 429 || it.status == 503)) it.copy(retryAfter = safeRetryAfter) else it
                }
                if (!res.ok) {
                    shouldDisconnect = true
                } else if (upperMethod == "POST" && accountGeneration.get() == requestAccountGen) {
                    if (normalizedPath == "/v3/remote/push/fcm/register") {
                        runCatching { onFcmSyncStateChanged?.invoke(true) }
                    } else if (normalizedPath == "/v3/remote/push/fcm/unregister") {
                        runCatching { onFcmSyncStateChanged?.invoke(false) }
                    }
                }
                if (allowRetry && code in RETRYABLE_HTTP_STATUS && attempt + 1 < maxAttempts) {
                    nextRetryDelayMs = computeRetryDelayMs(attempt, rawRetryAfter)
                    lastResult = res
                    continue
                }
                val fenced = AgentHubHttpCancelSupport.fenceCompletedResult(
                    upperMethod, res, accountGeneration.get(), requestAccountGen, effectiveCancelled, abortedByHook,
                )
                if (fenced !== res) shouldDisconnect = true
                return fenced
            } catch (e: IOException) {
                shouldDisconnect = true
                if (AgentHubHttpCancelSupport.isRequestCancelled(effectiveCancelled, abortedByHook)) {
                    return AgentHubHttpCancelSupport.clientAbortedResult()
                }
                lastError = e
                if (!allowRetry || attempt + 1 >= maxAttempts) break
                if (e is AgentHubHttpCancelSupport.ResponseBodyTooLargeException) break
                if (isNonRecoverableSslException(e)) break
                if (isSocketTimeoutException(e) && attempt > 0) break
                nextRetryDelayMs = computeRetryDelayMs(attempt)
            } catch (e: Exception) {
                shouldDisconnect = true
                if (AgentHubHttpCancelSupport.isRequestCancelled(effectiveCancelled, abortedByHook)) {
                    return AgentHubHttpCancelSupport.clientAbortedResult()
                }
                lastError = e
                break
            } finally {
                if (upperMethod == "GET") activeGetConnections.unregister(conn)
                AgentHubHttpCancelSupport.clearAbortableConnection(onAbortableConnection)
                if (shouldDisconnect) runCatching { conn?.disconnect() }
            }
        }

        if (lastResult != null) return lastResult
        val err = lastError ?: IOException("Unknown AgentHub error")
        val (causeCode, msg) = LoopbackHttpSupport.classifyNetworkFailure(err, targetUrl, "AgentHub 网关")
        return GatewayCallResult(
            ok = false,
            status = 502,
            bodyJson = buildJsonObject {
                put("ok", false)
                put("error", "AGENTHUB_UNREACHABLE")
                put("causeCode", causeCode)
                put("message", msg)
            }.toString(),
        )
    }

    fun proxySseStream(
        query: String,
        lastEventId: String?,
        clientOutput: OutputStream,
        loopbackHost: String,
        boundPort: Int,
        desktopPath: String? = null,
    ) {
        val streamGeneration = activeSseConnections.currentGeneration()
        val cfg = configStore.getAgentHubConfig()
        val validated = validateBaseUrl(cfg.baseUrl)
        if (validated == null) {
            val body = """{"ok":false,"error":"AGENTHUB_NOT_CONFIGURED","message":"AgentHub Gateway URL is not configured."}"""
            writeRawJson(clientOutput, if (cfg.baseUrl.isBlank()) 503 else 400, body, loopbackHost, boundPort)
            return
        }
        val cleanQuery = LoopbackHttpCodec.stripQueryParam(query, "osmat_token")
        val qs = if (cleanQuery.isBlank()) "" else "?$cleanQuery"
        val targetUrl = "${validated.baseUrl}${desktopPath ?: "/v3/remote/stream"}$qs"
        val contentType = if (desktopPath == null) "text/event-stream" else DESKTOP_STREAM_CONTENT_TYPE
        var conn: HttpURLConnection? = null
        var headersWritten = false
        try {
            conn = openConnection(targetUrl).apply {
                requestMethod = "GET"
                instanceFollowRedirects = false
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = SSE_READ_TIMEOUT_MS
                setRequestProperty("Accept", contentType)
                setRequestProperty("Accept-Encoding", "identity")
                setRequestProperty("Cache-Control", "no-cache")
                if (!lastEventId.isNullOrBlank()) setRequestProperty("Last-Event-ID", lastEventId)
                attachCredentials(this, validated.isHttps, cfg)
            }
            if (!activeSseConnections.registerIfCurrent(conn, streamGeneration)) {
                headersWritten = true
                writeRawJson(
                    clientOutput,
                    503,
                    SSE_STREAM_INVALIDATED_JSON,
                    loopbackHost,
                    boundPort,
                )
                return
            }
            val code = AgentHubHttpCancelSupport.readResponseCodeWithWatchdog(
                conn, ssePreHeaderTimeoutMs,
            ) { !activeSseConnections.isGenerationCurrent(streamGeneration) }
            if (code in 300..399) {
                headersWritten = true
                writeRawJson(
                    clientOutput,
                    502,
                    """{"ok":false,"error":"AGENTHUB_REDIRECT_BLOCKED","code":"AGENTHUB_REDIRECT_BLOCKED","message":"Upstream AgentHub redirect blocked."}""",
                    loopbackHost,
                    boundPort,
                )
                return
            }
            if (code !in 200..299) {
                val retryAfter = RetryAfterHeaderCodec.extractSanitized(conn, code)
                val errBody = RetryAfterHeaderCodec.readBoundedUtf8(conn.errorStream)
                headersWritten = true
                writeRawJson(clientOutput, code, wrapJsonOrError(errBody, false, "HTTP_$code"), loopbackHost, boundPort, retryAfter)
                return
            }
            val invalidSseErr = if (desktopPath == null) {
                AgentHubResponseValidator.validateSseContentTypeErrorJson(conn.contentType)
            } else {
                DESKTOP_STREAM_UNSUPPORTED_JSON.takeUnless { conn.contentType.orEmpty().startsWith(contentType) }
            }
            if (invalidSseErr != null) {
                headersWritten = true
                writeRawJson(clientOutput, if (desktopPath == null) 502 else 501, invalidSseErr, loopbackHost, boundPort)
                return
            }
            val replayEpoch = conn.getHeaderField("x-agenthub-replay-epoch")?.trim()?.takeIf { it.isNotEmpty() }
            val header = buildString {
                append("HTTP/1.1 200 OK\r\n")
                append("Content-Type: $contentType${if (desktopPath == null) "; charset=utf-8" else ""}\r\n")
                append("Cache-Control: no-cache, no-transform\r\n")
                append("Connection: keep-alive\r\n")
                if (replayEpoch != null && !replayEpoch.contains('\r') && !replayEpoch.contains('\n')) {
                    append("X-AgentHub-Replay-Epoch: $replayEpoch\r\n")
                }
                append("Access-Control-Allow-Origin: http://$loopbackHost:$boundPort\r\n")
                append("\r\n")
            }
            if (!activeSseConnections.isGenerationCurrent(streamGeneration)) {
                headersWritten = true
                writeRawJson(
                    clientOutput,
                    503,
                    SSE_STREAM_INVALIDATED_JSON,
                    loopbackHost,
                    boundPort,
                )
                return
            }
            headersWritten = true
            clientOutput.write(header.toByteArray(StandardCharsets.UTF_8))
            clientOutput.flush()
            BufferedInputStream(conn.inputStream).use { input ->
                val buf = ByteArray(32 * 1024)
                while (true) {
                    val n = input.read(buf)
                    if (n <= 0 || !activeSseConnections.isGenerationCurrent(streamGeneration)) break
                    clientOutput.write(buf, 0, n)
                    clientOutput.flush()
                }
            }
        } catch (e: Exception) {
            if (!headersWritten) {
                val (causeCode, msg) = LoopbackHttpSupport.classifyNetworkFailure(e, targetUrl, "AgentHub 事件流")
                val errJson = buildJsonObject {
                    put("ok", false)
                    put("error", "AGENTHUB_UPSTREAM_UNREACHABLE")
                    put("causeCode", causeCode)
                    put("message", msg)
                }.toString()
                runCatching { writeRawJson(clientOutput, 502, errJson, loopbackHost, boundPort) }
            }
        } finally {
            activeSseConnections.unregister(conn)
            runCatching { conn?.disconnect() }
        }
    }

    internal fun attachCredentials(
        conn: HttpURLConnection,
        isHttps: Boolean,
        cfg: SecureConfigStore.AgentHubGatewayConfig,
    ) {
        if (cfg.token.isNotBlank()) {
            conn.setRequestProperty("Authorization", "Bearer ${cfg.token}")
        } else if (cfg.cookie.isNotBlank() && (!cfg.cookie.startsWith("__Host-") || isHttps)) {
            conn.setRequestProperty("Cookie", cfg.cookie)
        }
        if (isHttps && cfg.cfClientId.isNotBlank() && cfg.cfClientSecret.isNotBlank()) {
            conn.setRequestProperty("CF-Access-Client-Id", cfg.cfClientId)
            conn.setRequestProperty("CF-Access-Client-Secret", cfg.cfClientSecret)
        }
    }

    internal fun wrapJsonOrError(
        raw: String,
        ok: Boolean,
        fallbackCode: String,
        contentType: String? = null,
    ): String = AgentHubResponseValidator.wrapJsonOrError(raw, ok, fallbackCode, contentType, json)

    private fun readValidResponseCode(conn: HttpURLConnection): Int {
        val code = LoopbackHttpSupport.readResponseCodeSafely(conn)
        if (code < 100) throw IOException("Upstream closed before HTTP status (code=$code)")
        return code
    }

    private fun writeRawJson(
        output: OutputStream,
        status: Int,
        body: String,
        host: String,
        port: Int,
        retryAfter: String? = null,
    ) = RetryAfterHeaderCodec.writeRawJson(output, status, body, host, port, retryAfter)

    companion object {
        private const val DESKTOP_STREAM_CONTENT_TYPE = "application/octet-stream"
        private const val DESKTOP_STREAM_UNSUPPORTED_JSON = """{"ok":false,"error":"desktop_stream_unsupported"}"""
        private val DESKTOP_STREAM_PATH = Regex("/v3/remote/runners/[^/]+/desktop/stream")

        fun isDesktopStream(method: String, path: String): Boolean =
            method == "GET" && DESKTOP_STREAM_PATH.matches(path)

        private const val CONNECT_TIMEOUT_MS = 10_000
        private const val READ_TIMEOUT_MS = 20_000
        private const val LARGE_READ_TIMEOUT_MS = 30_000
        internal const val SSE_PRE_HEADER_READ_TIMEOUT_MS = 10_000
        internal const val SSE_READ_TIMEOUT_MS = 65_000
        private const val MAX_IDEMPOTENT_GET_ATTEMPTS = 3
        internal const val MAX_RETRY_AFTER_MS = RetryAfterHeaderCodec.MAX_RETRY_AFTER_MS
        internal val RETRYABLE_HTTP_STATUS = setOf(408, 502, 503, 504, 520, 522, 524, 529)
        private val TRAILING_API_SUFFIX_RE = Regex("/(?:v1(?:/auth/login)?|v3/remote)$", RegexOption.IGNORE_CASE)
        private const val SSE_STREAM_INVALIDATED_JSON =
            """{"ok":false,"error":"SSE_STREAM_INVALIDATED","code":"SSE_STREAM_INVALIDATED","message":"AgentHub stream invalidated by account or network change."}"""

        internal fun computeRetryDelayMs(
            attempt: Int,
            retryAfterHeader: String? = null,
            randomUnit: Double = ThreadLocalRandom.current().nextDouble(),
            nowEpochMs: Long = System.currentTimeMillis(),
        ): Long = RetryAfterHeaderCodec.computeRetryDelayMs(attempt, retryAfterHeader, randomUnit, nowEpochMs)

        internal fun buildFlightKey(
            targetUrl: String,
            cfg: SecureConfigStore.AgentHubGatewayConfig,
            transportGeneration: Long = 0L,
            accountGeneration: Long = 0L,
        ): String = AgentHubHttpCancelSupport.buildFlightKey(targetUrl, cfg, transportGeneration, accountGeneration)

        internal fun isNonRecoverableSslException(err: Throwable): Boolean =
            AgentHubHttpCancelSupport.isNonRecoverableSslException(err)

        private fun isSocketTimeoutException(err: Throwable): Boolean =
            AgentHubHttpCancelSupport.isSocketTimeoutException(err)

        private fun isLargeReadEndpoint(path: String): Boolean =
            path.endsWith("/hello") || path.endsWith("/events") || path.endsWith("/commands") || path.contains("/usage")

        private fun isCoalesceableReadPath(path: String): Boolean =
            path == "/v3/remote/sessions" ||
                (path.startsWith("/v3/remote/runners/") && path.endsWith("/hello"))

        private fun percentDecodeStrict(segment: String): String? {
            if ('%' !in segment) return segment
            val out = java.io.ByteArrayOutputStream(segment.length)
            var i = 0
            while (i < segment.length) {
                val ch = segment[i]
                if (ch == '%') {
                    if (i + 2 >= segment.length) return null
                    val hi = Character.digit(segment[i + 1], 16)
                    val lo = Character.digit(segment[i + 2], 16)
                    if (hi < 0 || lo < 0) return null
                    out.write((hi shl 4) or lo)
                    i += 3
                } else {
                    val bytes = ch.toString().toByteArray(StandardCharsets.UTF_8)
                    out.write(bytes)
                    i += 1
                }
            }
            return out.toString(StandardCharsets.UTF_8.name())
        }

        fun normalizeRemoteV3Path(rawPath: String): String? {
            if (rawPath.isBlank() || '\\' in rawPath || '\u0000' in rawPath || rawPath.contains("//")) return null
            if (!rawPath.startsWith("/v3/remote/") || rawPath == "/v3/remote/") return null
            val rawSegments = rawPath.split('/').drop(1)
            if (rawSegments.size < 3 || rawSegments[0] != "v3" || rawSegments[1] != "remote") return null

            for (seg in rawSegments) {
                if (seg.isEmpty() || seg == "." || seg == "..") return null
                if (seg.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7F }) return null
                val decoded = percentDecodeStrict(seg) ?: return null
                if (decoded.isEmpty() || decoded == "." || decoded == ".." ||
                    '/' in decoded || '\\' in decoded || '\u0000' in decoded
                ) {
                    return null
                }
            }
            // Confirm URI syntax validity while preserving safe percent-encoding (e.g. %20, +)
            val parsed = runCatching { URI("http://127.0.0.1$rawPath") }.getOrNull() ?: return null
            if (parsed.rawPath != rawPath) return null
            return rawPath
        }

        fun validateBaseUrl(rawUrl: String): ValidatedEndpoint? {
            val trimmed = rawUrl.trim().trimEnd('/')
            if (trimmed.isEmpty()) return null
            val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
            val scheme = uri.scheme?.lowercase() ?: return null
            if (scheme != "https" && scheme != "http") return null
            if (!uri.userInfo.isNullOrEmpty() || !uri.rawUserInfo.isNullOrEmpty()) return null
            val host = uri.host?.lowercase()?.trim('[', ']') ?: return null
            val isHttps = scheme == "https"
            if (!isHttps && !isPrivateOrLoopbackHost(host)) return null
            val cleanPath = (uri.rawPath ?: "").trimEnd('/').replace(TRAILING_API_SUFFIX_RE, "")
            val hostPart = if (':' in host) "[$host]" else host
            val portPart = if (uri.port in 1..65535) ":${uri.port}" else ""
            return ValidatedEndpoint(baseUrl = "$scheme://$hostPart$portPart$cleanPath", isHttps = isHttps)
        }

        fun extractSessionCookie(setCookies: List<String>, allowHostPrefix: Boolean): String? {
            for (raw in setCookies) {
                val first = raw.substringBefore(';').trim()
                val eq = first.indexOf('=')
                if (eq <= 0) continue
                val name = first.substring(0, eq).trim()
                val value = first.substring(eq + 1).trim()
                if (value.isEmpty()) continue
                if (name == "__Host-agent_pulse_session" && allowHostPrefix) return "$name=$value"
                if (name == "agent_pulse_session") return "$name=$value"
            }
            return null
        }

        internal fun isPrivateOrLoopbackHost(host: String): Boolean {
            if (host == "localhost" || host == "127.0.0.1" || host == "::1" || host.endsWith(".local") || host.endsWith(".ts.net")) {
                return true
            }
            val parts = host.split('.')
            if (parts.size != 4) return false
            val nums = parts.map { it.toIntOrNull() ?: return false }
            if (nums.any { it !in 0..255 }) return false
            val (a, b) = nums[0] to nums[1]
            return a == 10 || a == 127 || (a == 192 && b == 168) || (a == 172 && b in 16..31) || (a == 100 && b in 64..127)
        }
    }
}
