package dev.tanner.osmat.keepalive

import dev.tanner.osmat.agenthub.FailFastSseQueue
import dev.tanner.osmat.agenthub.NativeAgentHubStreamPolicy
import dev.tanner.osmat.security.BranchSessionResult
import dev.tanner.osmat.security.PcSessionContextSupport
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SessionCapacityExceededException
import dev.tanner.osmat.security.SessionSearchSupport
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.OutputStream
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.util.UUID
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * Dispatcher for Osmat Android Edge v2.6.5 Session, Detached Run Stream, Active Run Replay,
 * Steer/Abort, and Interactive HITL Approval routes (`/v1/sessions`, `/v1/runs`, `/v1/approvals`).
 *
 * Author: Tanner
 */
internal class LoopbackSessionAndRunRoutes(
    private val json: Json,
    private val configStore: SecureConfigStore,
    private val agentRunner: OnDeviceAgentRunner,
    private val runRegistry: AndroidRunRegistry,
    private val onRunWakeAcquire: (() -> Long)?,
    private val onRunWakeRelease: ((Long) -> Unit)?,
    private val onInlineApprovalNeeded: ((approvalId: String, summary: String, sessionId: String?, runId: String?) -> Unit)? = null,
) {

    private fun activeAccountScope(): PcSessionContextSupport.AgentHubAccountScope =
        PcSessionContextSupport.AgentHubAccountScope.fromConfig(configStore.getAgentHubConfig())

    fun tryHandle(
        sock: Socket,
        req: LoopbackHttpCodec.ParsedHttpRequest,
        safeHeaders: Map<String, String>,
        output: OutputStream,
        loopbackHost: String,
        boundPort: Int,
        keepAlive: Boolean = false,
    ): Boolean {
        val respond: (Int, String) -> Unit = { status, body ->
            LoopbackHttpCodec.writeJsonResponse(output, status, body, loopbackHost, boundPort, keepAlive)
        }
        val parseBody: () -> JsonObject? = {
            if (req.body.isBlank()) buildJsonObject {} else json.parseObjectOrNull(req.body)
        }

        val method = req.method
        val path = req.path

        when {
            method == "GET" && path == "/v1/sessions" -> {
                val summary = req.query["summary"] == "1" || req.query["summary"].equals("true", ignoreCase = true)
                val includeArchived = req.query["includeArchived"] == "1" ||
                    req.query["includeArchived"].equals("true", ignoreCase = true)
                val list = configStore.listSessions()
                    .let { records -> if (includeArchived) records else records.filterNot { it.archived } }
                    .sortedWith(compareByDescending<SecureConfigStore.StoredSessionRecord> { it.pinned }.thenByDescending { it.updatedAt })
                val activeAccount = activeAccountScope()
                respond(
                    200,
                    buildJsonObject {
                        put("ok", true)
                        put("sessions", buildJsonArray { list.forEach { add(it.toJson(includeEntries = !summary, activeAccount = activeAccount)) } })
                    }.toString(),
                )
                return true
            }

            method == "POST" && path == "/v1/sessions" -> {
                val body = parseBody() ?: run {
                    respond(400, """{"ok":false,"error":"invalid_json"}""")
                    return true
                }
                val id = body["id"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                    ?: body["sessionId"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                    ?: generateSessionId()
                val title = body["title"].strOrNull()?.trim()?.ifEmpty { "New Session" } ?: "New Session"
                val modelId = body["modelId"].strOrNull() ?: configStore.getGatewayConfig().defaultModel
                val allowedToolsList = body["allowedTools"].arrOrNull()
                    ?.mapNotNull { it.strOrNull()?.trim()?.takeIf(String::isNotEmpty) }
                    ?.distinct()
                    .orEmpty()
                val parsedGen = PhoneWireGenerationParams.parseOrRespond(body, respond) ?: return true
                val saved = try {
                    configStore.createSessionIfAbsent(
                        SecureConfigStore.StoredSessionRecord(
                            id = id,
                            title = title,
                            modelId = modelId,
                            groupId = body["groupId"].strOrNull()?.trim().orEmpty(),
                            harnessMode = body["harnessMode"].strOrNull()?.trim()?.ifEmpty { "auto" } ?: "auto",
                            executionPlane = body["executionPlane"].strOrNull()?.trim()?.ifEmpty { "phone-direct-api" } ?: "phone-direct-api",
                            strengthProfile = body["strengthProfile"].strOrNull()?.trim().orEmpty(),
                            effort = body["effort"].strOrNull()?.trim().orEmpty(),
                            allowedTools = allowedToolsList, generationParams = parsedGen.value,
                        ),
                    )
                } catch (err: SessionCapacityExceededException) {
                    respondSessionCapacityExceeded(respond, err)
                    return true
                }
                if (saved == null) {
                    respond(
                        409,
                        buildJsonObject {
                            put("ok", false)
                            put("code", "SESSION_ALREADY_EXISTS")
                            put("error", "SESSION_ALREADY_EXISTS")
                            put("message", "Session \"$id\" already exists.")
                        }.toString(),
                    )
                    return true
                }
                respond(200, buildJsonObject { put("ok", true); put("session", saved.toJson()) }.toString())
                return true
            }

            method == "GET" && path == "/v1/sessions/search" -> {
                val parsed = SessionSearchSupport.parseSearchRequest(req.query)
                if (parsed is SessionSearchSupport.ParsedSessionSearchRequest.Invalid) {
                    respond(400, parsed.toJson().toString())
                    return true
                }
                val valid = parsed as SessionSearchSupport.ParsedSessionSearchRequest.Valid
                val hits = SessionSearchSupport.searchSessions(
                    sessions = configStore.listSessions(),
                    query = valid.query,
                    limit = valid.limit,
                    offset = valid.offset,
                    options = valid.options,
                    activeAccount = activeAccountScope(),
                )
                respond(
                    200,
                    buildJsonObject {
                        put("ok", true)
                        put("query", valid.query)
                        put("hits", buildJsonArray { hits.forEach { add(it.toJson()) } })
                        put("count", hits.size)
                        put("offset", valid.offset)
                        put("limit", valid.limit)
                    }.toString(),
                )
                return true
            }

            path.startsWith("/v1/sessions/") -> {
                return handleSessionSubRoute(req, path, parseBody, respond)
            }

            method == "POST" && path == "/v1/runs/stream" -> {
                handleDetachedRunStream(sock, safeHeaders, output, loopbackHost, boundPort, parseBody, respond)
                return true
            }

            method == "GET" && path == "/v1/runs/active" -> {
                val sid = req.query["sessionId"]?.trim()?.takeIf { it.isNotEmpty() }
                val runsArr = runRegistry.listActiveRuns(sid)
                val firstActive = runsArr.firstOrNull() ?: JsonNull
                respond(
                    200,
                    buildJsonObject {
                        put("ok", true)
                        put("runs", runsArr)
                        put("active", firstActive)
                    }.toString(),
                )
                return true
            }

            path.startsWith("/v1/runs/") -> {
                return handleRunSubRoute(sock, method, path, req, safeHeaders, output, loopbackHost, boundPort, parseBody, respond)
            }

            method == "POST" && path.startsWith("/v1/approvals/") -> {
                val approvalId = LoopbackHttpCodec.decodeUrlPath(path.removePrefix("/v1/approvals/")).trim()
                if (approvalId.isEmpty() || '/' in approvalId) {
                    respond(400, """{"ok":false,"error":"invalid_approval_id"}""")
                    return true
                }
                val body = parseBody() ?: run {
                    respond(400, """{"ok":false,"error":"invalid_json"}""")
                    return true
                }
                val approvedPrim = body["approved"] as? JsonPrimitive
                val approved = if (approvedPrim != null && !approvedPrim.isString) approvedPrim.booleanOrNull else null
                if (approved == null) {
                    respond(400, """{"ok":false,"error":"invalid_approval_payload","message":"Request body must include boolean approved."}""")
                    return true
                }
                val allowInSession = body["allowInSession"].boolOrNull() == true
                val reason = body["reason"].strOrNull()
                val scopeSessionId = body["sessionId"].strOrNull()
                val scopeRunId = body["runId"].strOrNull()
                val res = runRegistry.resolveApproval(approvalId, approved, allowInSession, reason, scopeSessionId, scopeRunId)
                if (res.conflict != null) {
                    respond(
                        409,
                        buildJsonObject {
                            put("ok", false)
                            put("error", res.conflict)
                            put("message", res.message ?: "Approval $approvalId scope conflict.")
                        }.toString(),
                    )
                    return true
                }
                if (!res.found) {
                    respond(404, """{"ok":false,"error":"not_found","message":"Approval $approvalId not found."}""")
                    return true
                }
                respond(
                    200,
                    buildJsonObject {
                        put("ok", true)
                        put("resumed", true)
                        res.runId?.let { put("runId", it) }
                        res.sessionId?.let { put("sessionId", it) }
                        put(
                            "approval",
                            buildJsonObject {
                                put("approvalId", res.approvalId ?: approvalId)
                                put("status", if (approved) "approved" else "denied")
                            },
                        )
                    }.toString(),
                )
                return true
            }
        }
        return false
    }

    private fun handleSessionSubRoute(
        req: LoopbackHttpCodec.ParsedHttpRequest,
        path: String,
        parseBody: () -> JsonObject?,
        respond: (Int, String) -> Unit,
    ): Boolean {
        val method = req.method
        val rest = path.removePrefix("/v1/sessions/")
        val slashIdx = rest.indexOf('/')
        if (slashIdx < 0) {
            val sessionId = LoopbackHttpCodec.decodeUrlPath(rest)
            when (method) {
                "GET" -> {
                    val found = configStore.getSession(sessionId)
                    if (found == null) respond(404, """{"ok":false,"error":"session_not_found"}""")
                    else respond(200, buildJsonObject { put("ok", true); put("session", found.toJson(activeAccount = activeAccountScope())) }.toString())
                    return true
                }
                "PATCH" -> {
                    val body = parseBody() ?: run {
                        respond(400, """{"ok":false,"error":"invalid_json"}""")
                        return true
                    }
                    val todosList = body["todos"].arrOrNull()?.let(OnDeviceAgentHelpers::toStoredTodos)
                    val allowedToolsList = body["allowedTools"].arrOrNull()
                        ?.mapNotNull { it.strOrNull()?.trim()?.takeIf(String::isNotEmpty) }
                        ?.distinct()
                    val parsedGen = PhoneWireGenerationParams.parseOrRespond(body, respond) ?: return true
                    val groupIdPatch = when {
                        !body.containsKey("groupId") -> null
                        body["groupId"] is JsonNull -> ""
                        else -> body["groupId"].strOrNull()?.trim() ?: ""
                    }
                    val updated = try {
                        configStore.patchSessionMetadata(
                            sessionId = sessionId,
                            title = body["title"].strOrNull(),
                            pinned = body["pinned"].boolOrNull(),
                            archived = body["archived"].boolOrNull(),
                            groupId = groupIdPatch,
                            modelId = body["modelId"].strOrNull(),
                            harnessMode = body["harnessMode"].strOrNull(),
                            executionPlane = body["executionPlane"].strOrNull(),
                            strengthProfile = body["strengthProfile"].strOrNull(),
                            effort = body["effort"].strOrNull()?.trim(),
                            todos = todosList,
                            allowedTools = allowedToolsList,
                            generationParams = parsedGen.value,
                            updateGenerationParams = parsedGen.hasField,
                        )
                    } catch (err: SessionCapacityExceededException) {
                        respondSessionCapacityExceeded(respond, err)
                        return true
                    }
                    if (updated == null) respond(404, """{"ok":false,"error":"session_not_found"}""")
                    else respond(200, buildJsonObject {
                        put("ok", true)
                        put("session", updated.toJson(includeEntries = req.query["summary"] != "1", activeAccount = activeAccountScope()))
                    }.toString())
                    return true
                }
                "DELETE" -> {
                    runRegistry.abortSessionRunAndAwait(sessionId, "Session deleted.")
                    val deleted = configStore.deleteSession(sessionId)
                    respond(200, buildJsonObject { put("ok", true); put("deleted", deleted) }.toString())
                    return true
                }
            }
            return false
        }

        val sessionId = LoopbackHttpCodec.decodeUrlPath(rest.substring(0, slashIdx))
        val subAction = rest.substring(slashIdx + 1)
        return when {
            method == "POST" && subAction == "truncate" -> {
                val body = parseBody() ?: run {
                    respond(400, """{"ok":false,"error":"invalid_json"}""")
                    return true
                }
                val keepCount = body["keepCount"].intOrNull()
                val beforeEntryId = body["beforeEntryId"].strOrNull()
                val afterEntryId = body["afterEntryId"].strOrNull()
                if (!configStore.canTruncateSession(
                        sessionId = sessionId,
                        keepCount = keepCount,
                        beforeEntryId = beforeEntryId,
                        afterEntryId = afterEntryId,
                    )
                ) {
                    respond(404, """{"ok":false,"error":"not_found","message":"Session or entry not found."}""")
                    return true
                }
                runRegistry.abortSessionRunAndAwait(sessionId, "Session truncated.")
                val updated = configStore.truncateSession(
                    sessionId = sessionId,
                    keepCount = keepCount,
                    beforeEntryId = beforeEntryId,
                    afterEntryId = afterEntryId,
                )
                if (updated == null) {
                    respond(404, """{"ok":false,"error":"not_found","message":"Session or entry not found."}""")
                } else {
                    respond(200, buildJsonObject { put("ok", true); put("session", updated.toJson(activeAccount = activeAccountScope())) }.toString())
                }
                true
            }

            method == "POST" && subAction == "branch" -> {
                val body = parseBody() ?: run {
                    respond(400, """{"ok":false,"error":"invalid_json"}""")
                    return true
                }
                val before = body["beforeEntryId"].strOrNull()?.trim()
                if (before != null && before.isEmpty()) {
                    respond(400, """{"ok":false,"error":"invalid_entry_id"}""")
                    return true
                }
                val entryId = before ?: body["entryId"].strOrNull().orEmpty()
                val newSessionId = body["newSessionId"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                val newTitle = body["newTitle"].strOrNull() ?: body["title"].strOrNull()
                val result = try {
                    configStore.branchSessionWithResult(sessionId, entryId, newSessionId, newTitle, beforeEntry = before != null)
                } catch (err: SessionCapacityExceededException) {
                    respondSessionCapacityExceeded(respond, err)
                    return true
                }
                when (result) {
                    is BranchSessionResult.NotFound -> {
                        respond(404, """{"ok":false,"error":"not_found","message":"Session or entry not found."}""")
                    }
                    is BranchSessionResult.AlreadyExists -> {
                        respond(
                            409,
                            buildJsonObject {
                                put("ok", false)
                                put("code", "SESSION_ALREADY_EXISTS")
                                put("error", "SESSION_ALREADY_EXISTS")
                                put("message", "Session \"${result.sessionId}\" already exists.")
                            }.toString(),
                        )
                    }
                    is BranchSessionResult.Success -> {
                        respond(200, buildJsonObject { put("ok", true); put("session", result.session.toJson(activeAccount = activeAccountScope())) }.toString())
                    }
                }
                true
            }

            method == "GET" && subAction == "export" -> {
                val exported = configStore.exportSessionMarkdown(sessionId, activeAccount = activeAccountScope())
                if (exported == null) {
                    respond(404, """{"ok":false,"error":"session_not_found"}""")
                } else {
                    respond(
                        200,
                        buildJsonObject {
                            put("ok", true)
                            put("markdown", exported.first)
                            put("filename", exported.second)
                        }.toString(),
                    )
                }
                true
            }

            else -> false
        }
    }

    private fun respondSessionCapacityExceeded(
        respond: (Int, String) -> Unit,
        err: SessionCapacityExceededException,
    ) {
        respond(
            409,
            buildJsonObject {
                put("ok", false)
                put("code", "SESSION_CAPACITY_EXCEEDED")
                put("error", "session_capacity_exceeded")
                put("message", err.message ?: "Pinned sessions have reached the limit. Unpin a session first.")
            }.toString(),
        )
    }

    private fun handleRunSubRoute(
        sock: Socket,
        method: String,
        path: String,
        req: LoopbackHttpCodec.ParsedHttpRequest,
        safeHeaders: Map<String, String>,
        output: OutputStream,
        loopbackHost: String,
        boundPort: Int,
        parseBody: () -> JsonObject?,
        respond: (Int, String) -> Unit,
    ): Boolean {
        val rest = path.removePrefix("/v1/runs/")
        val slashIdx = rest.indexOf('/')
        if (slashIdx <= 0) return false
        val runId = LoopbackHttpCodec.decodeUrlPath(rest.substring(0, slashIdx)).trim()
        val subAction = rest.substring(slashIdx + 1)

        return when {
            method == "GET" && subAction == "prompt-suggestion" -> {
                val suggestion = runRegistry.getPromptSuggestion(runId, req.query["sessionId"].orEmpty())
                respond(200, buildJsonObject { put("suggestion", suggestion ?: JsonNull) }.toString())
                true
            }

            method == "GET" && subAction == "events" -> {
                val afterRaw = req.query["after"]
                    ?: safeHeaders.entries.firstOrNull { it.key.equals("last-event-id", ignoreCase = true) }?.value
                val afterSeq = (afterRaw?.toLongOrNull() ?: 0L).coerceAtLeast(0L)
                val pendingFrames = FailFastSseQueue<RunStreamSignal>(
                    ArrayBlockingQueue(RUN_EVENT_QUEUE_CAPACITY),
                    RunStreamSignal.Close,
                )
                val sub = runRegistry.subscribe(runId, afterSeq, onClose = { pendingFrames.close() }) { frame ->
                    pendingFrames.offerEvent(RunStreamSignal.Frame(frame))
                }
                if (!sub.found) {
                    respond(404, """{"ok":false,"error":"run_not_found","message":"Run not found or expired."}""")
                    return true
                }
                if (sub.replayGap) {
                    sub.unsubscribe()
                    respond(410, LoopbackHttpCodec.buildReplayGapErrorJson(runId, afterSeq, sub))
                    return true
                }
                sock.soTimeout = 0
                LoopbackHttpCodec.writeSseStreamHeaders(
                    output,
                    loopbackHost,
                    boundPort,
                    extraHeaders = mapOf("X-Osmat-Run-Id" to runId),
                )
                streamSubscribedRun(sub, pendingFrames, afterSeq, output)
                true
            }

            method == "POST" && subAction == "abort" -> {
                val (aborted, sid) = runRegistry.abortRun(runId)
                respond(
                    200,
                    buildJsonObject {
                        put("ok", true)
                        put("aborted", aborted)
                        put("runId", runId)
                        sid?.let { put("sessionId", it) }
                    }.toString(),
                )
                true
            }

            method == "POST" && subAction == "steer" -> {
                val body = parseBody() ?: run {
                    respond(400, """{"ok":false,"error":"invalid_json"}""")
                    return true
                }
                val rawImages = body["images"].arrOrNull()
                val images = OnDeviceAgentHelpers.sanitizeIncomingImages(rawImages)
                if ("images" in body && rawImages?.size != images.size) {
                    respond(400, """{"ok":false,"error":"invalid_images"}""")
                    return true
                }
                val documents = PhoneWireDocuments.parseOrRespond(body, respond) ?: return true
                val rawText = (body["message"].strOrNull() ?: body["text"].strOrNull()).orEmpty()
                val text = PhoneWireDocuments.resolveDefaultPrompt(rawText, images.isNotEmpty(), documents.isNotEmpty())
                if (text.isEmpty()) {
                    respond(400, """{"ok":false,"error":"message_required"}""")
                    return true
                }
                val steerId = body["steerId"].strOrNull()?.takeIf { it.length in 1..128 }
                val (status, count) = runRegistry.enqueueSteer(
                    runId,
                    PhoneDirectWireClient.AgentMessage.User(text, images, steerId = steerId, documents = documents),
                )
                when (status) {
                    AndroidRunRegistry.SteerStatus.FULL -> respond(409, """{"ok":false,"error":"queue_full"}""")
                    AndroidRunRegistry.SteerStatus.CLOSED -> respond(409, """{"ok":false,"error":"steer_closed"}""")
                    AndroidRunRegistry.SteerStatus.INACTIVE -> respond(404, """{"ok":false,"error":"run_not_active"}""")
                    AndroidRunRegistry.SteerStatus.QUEUED -> respond(200, buildJsonObject { put("ok", true); put("queuedCount", count) }.toString())
                }
                true
            }

            else -> false
        }
    }

    private fun handleDetachedRunStream(
        sock: Socket,
        safeHeaders: Map<String, String>,
        output: OutputStream,
        loopbackHost: String,
        boundPort: Int,
        parseBody: () -> JsonObject?,
        respond: (Int, String) -> Unit,
    ) {
        val body = parseBody() ?: run {
            respond(400, """{"ok":false,"error":"invalid_json"}""")
            return
        }
        val rawImages = body["images"].arrOrNull()
        val images = OnDeviceAgentHelpers.sanitizeIncomingImages(rawImages)
        if ("images" in body && rawImages?.size != images.size) {
            respond(400, """{"ok":false,"error":"invalid_images"}""")
            return
        }
        val documents = PhoneWireDocuments.parseOrRespond(body, respond) ?: return
        val parsedGen = PhoneWireGenerationParams.parseOrRespond(body, respond) ?: return
        val topLevelGen = if (!parsedGen.hasField) PhoneWireGenerationParams.extractTopLevel(body) else null
        val effectivePrompt = PhoneWireDocuments.resolveDefaultPrompt(
            body["prompt"].strOrNull().orEmpty(),
            images.isNotEmpty(),
            documents.isNotEmpty(),
        )
        if (effectivePrompt.isEmpty()) {
            respond(400, """{"ok":false,"error":"prompt_required"}""")
            return
        }

        val bearer = safeHeaders.entries.firstOrNull { it.key.equals("authorization", ignoreCase = true) }
            ?.value?.removePrefix("Bearer ")?.trim()
            ?.takeIf { it.isNotEmpty() && !LoopbackHttpSupport.isMaskedSecretPlaceholder(it) }
        val requestedRunId = body["runId"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            ?: generateRunId()
        val sessionId = body["sessionId"].strOrNull()?.trim()?.ifEmpty { "default" } ?: "default"
        val maxTurns = body["maxTurns"].intOrNull() ?: OnDeviceAgentRunner.DEFAULT_MAX_TURNS
        val truncateBeforeEntryId = body["truncateBeforeEntryId"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
        val harnessMode = body["harnessMode"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
        val permissionPolicy = body["permissionPolicy"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
        val effort = body["effort"].strOrNull()?.trim()
        val enableApprovals = body["disableApprovals"].boolOrNull() != true
        val apiBaseUrl = body["apiBaseUrl"].strOrNull()
            ?: body["upstreamBaseUrl"].strOrNull()
            ?: body["magpieBaseUrl"].strOrNull()
        val apiKey = bearer ?: (body["apiKey"].strOrNull() ?: body["upstreamApiKey"].strOrNull())?.takeUnless {
            LoopbackHttpSupport.isMaskedSecretPlaceholder(it)
        }
        val modelId = body["modelId"].strOrNull() ?: body["model"].strOrNull()
        val wireProtocol = body["wireProtocol"].strOrNull()
        val policy = body["contextPolicy"].objOrNull()
        val contextWindow = body["contextWindow"].intOrNull()?.takeIf { it > 0 }

        val params = OnDeviceAgentRunner.AgentRunParams(
            runId = requestedRunId,
            sessionId = sessionId,
            prompt = effectivePrompt,
            apiBaseUrl = apiBaseUrl,
            apiKey = apiKey,
            wireProtocol = wireProtocol,
            modelId = modelId,
            persistModel = body["persistModel"].boolOrNull() != false,
            supportsImageInput = body["supportsImageInput"].boolOrNull() != false,
            supportsPdfInput = body["supportsPdfInput"].boolOrNull() != false,
            maxTurns = maxTurns, images = images, documents = documents,
            harnessMode = harnessMode,
            contextWindow = contextWindow,
            thresholdPct = policy?.get("thresholdPct").intOrNull()?.takeIf { it == 0 || it in 10..100 } ?: 78,
            keepRecentTurns = policy?.get("keepRecentTurns").intOrNull()?.takeIf { it in 1..20 } ?: 2,
            permissionPolicy = permissionPolicy, effort = effort,
            generationParams = if (parsedGen.hasField) parsedGen.value else topLevelGen,
            hasExplicitGenerationParams = parsedGen.hasField || topLevelGen != null,
            modelMaxOutputTokens = PhoneWireGenerationParams.parseModelMaxOutputTokens(body),
            assistantInstruction = body["assistantInstruction"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() },
            truncateBeforeEntryId = truncateBeforeEntryId, enableApprovals = enableApprovals,
        )

        val runId = runRegistry.startDetachedRun(
            runId = requestedRunId,
            sessionId = sessionId,
            onWakeAcquire = onRunWakeAcquire,
            onWakeRelease = onRunWakeRelease,
            resolveSessionEpoch = { supersededSameSession ->
                if (supersededSameSession) {
                    configStore.bumpSessionEpoch(sessionId)
                } else {
                    configStore.getSessionEpoch(sessionId)
                }
            },
            acceptsSteer = maxTurns > 1 && OnDeviceFileAndSkillTools.parseManualCompactCommand(effectivePrompt) == null,
        ) { handle ->
            val control = OnDeviceAgentRunner.AgentRunControl(
                isCancelled = { handle.isCancelled() },
                onAbortableConnection = { hook -> handle.setAbortConnectionHook(hook) },
                onActiveProcess = { proc -> handle.setActiveProcess(proc) },
                drainSteer = handle::drainSteer,
                schedulePromptSuggestion = if (body["suggestNextPrompt"].boolOrNull() == true) handle::schedulePromptSuggestion else null,
                awaitApproval = if (enableApprovals) {
                    { turn, toolCallId, toolName, input, code, reason, risk ->
                        handle.awaitApproval(
                            turn = turn,
                            toolCallId = toolCallId,
                            toolName = toolName,
                            input = input,
                            code = code,
                            reason = reason,
                            risk = risk,
                            onInlineNotify = onInlineApprovalNeeded?.let { cb ->
                                { approvalId, summary -> cb(approvalId, summary, sessionId, handle.runId) }
                            },
                        )
                    }
                } else {
                    null
                },
            )
            agentRunner.runStreaming(params.copy(initialSessionEpoch = handle.sessionEpoch), control) { event, dataJson ->
                handle.publishEvent(event, dataJson)
            }
        }

        val pendingFrames = FailFastSseQueue<RunStreamSignal>(
            ArrayBlockingQueue(RUN_EVENT_QUEUE_CAPACITY),
            RunStreamSignal.Close,
        )
        val sub = runRegistry.subscribe(runId, 0L, onClose = { pendingFrames.close() }) { frame ->
            pendingFrames.offerEvent(RunStreamSignal.Frame(frame))
        }
        if (sub.replayGap) {
            sub.unsubscribe()
            respond(410, LoopbackHttpCodec.buildReplayGapErrorJson(runId, 0L, sub))
            return
        }
        sock.soTimeout = 0
        LoopbackHttpCodec.writeSseStreamHeaders(
            output,
            loopbackHost,
            boundPort,
            extraHeaders = mapOf(
                "X-Osmat-Run-Id" to runId,
                "X-Osmat-Session-Id" to sessionId,
            ),
        )
        streamSubscribedRun(sub, pendingFrames, 0L, output)
    }

    internal sealed interface RunStreamSignal {
        class Frame(val frame: AndroidRunRegistry.BufferedRunEvent) : RunStreamSignal
        object Close : RunStreamSignal
    }

    internal fun streamSubscribedRun(
        sub: AndroidRunRegistry.SubscriptionResult,
        pendingFrames: FailFastSseQueue<RunStreamSignal>,
        afterSeq: Long,
        output: OutputStream,
    ) {
        try {
            var lastSentSeq = afterSeq.coerceAtLeast(0L)
            var sawTerminal = false
            var wroteReplay = false
            if (sub.replayGap) return
            for (missed in sub.replay) {
                if (missed.seq > lastSentSeq) {
                    if (NativeAgentHubStreamPolicy.hasSequenceGap(lastSentSeq, missed.seq, requireFromZero = true)) {
                        if (wroteReplay) output.flush()
                        return
                    }
                    LoopbackHttpCodec.writeSseEventWithId(output, missed.seq, missed.event, missed.dataJson, flush = false)
                    lastSentSeq = missed.seq
                    wroteReplay = true
                    if (isTerminalEvent(missed.event)) sawTerminal = true
                }
            }
            if (wroteReplay) output.flush()
            if (sub.finished || sawTerminal || pendingFrames.isOverflowed) return

            while (true) {
                if (pendingFrames.isOverflowed) return
                val first = pendingFrames.poll(15, TimeUnit.SECONDS)
                    ?: if (pendingFrames.isClosed) pendingFrames.poll() else null
                if (first == null) {
                    if (pendingFrames.isOverflowed || pendingFrames.isClosed) return
                    output.write(SSE_PING_BYTES)
                    output.flush()
                    continue
                }
                if (first is RunStreamSignal.Close || pendingFrames.isOverflowed) return
                var wroteBatch = false
                var closed = false
                val firstFrame = (first as RunStreamSignal.Frame).frame
                if (firstFrame.seq > lastSentSeq) {
                    if (NativeAgentHubStreamPolicy.hasSequenceGap(lastSentSeq, firstFrame.seq, requireFromZero = true)) {
                        return
                    }
                    LoopbackHttpCodec.writeSseEventWithId(output, firstFrame.seq, firstFrame.event, firstFrame.dataJson, flush = false)
                    lastSentSeq = firstFrame.seq
                    wroteBatch = true
                    if (isTerminalEvent(firstFrame.event)) sawTerminal = true
                }
                while (!sawTerminal) {
                    if (pendingFrames.isOverflowed) {
                        closed = true
                        break
                    }
                    var next = pendingFrames.poll()
                    if (next == null) {
                        if (pendingFrames.isClosed) {
                            next = pendingFrames.poll()
                            if (next == null) {
                                closed = true
                                break
                            }
                        } else {
                            break
                        }
                    }
                    if (next is RunStreamSignal.Close || pendingFrames.isOverflowed) {
                        closed = true
                        break
                    }
                    val nextFrame = (next as RunStreamSignal.Frame).frame
                    if (nextFrame.seq > lastSentSeq) {
                        if (NativeAgentHubStreamPolicy.hasSequenceGap(lastSentSeq, nextFrame.seq, requireFromZero = true)) {
                            closed = true
                            break
                        }
                        LoopbackHttpCodec.writeSseEventWithId(output, nextFrame.seq, nextFrame.event, nextFrame.dataJson, flush = false)
                        lastSentSeq = nextFrame.seq
                        wroteBatch = true
                        if (isTerminalEvent(nextFrame.event)) sawTerminal = true
                    }
                }
                if (wroteBatch) output.flush()
                if (sawTerminal || closed) return
            }
        } catch (_: Exception) {
            // Detached subscriber disconnected; background Agent coroutine continues running undisturbed.
        } finally {
            sub.unsubscribe()
        }
    }

    private fun isTerminalEvent(event: String): Boolean = event == "run_done" || event == "run_error"

    companion object {
        private const val RUN_EVENT_QUEUE_CAPACITY = 256
        private val SSE_PING_BYTES = ": ping\n\n".toByteArray(StandardCharsets.UTF_8)

        internal fun generateRunId(): String =
            "run-${System.currentTimeMillis()}-${UUID.randomUUID().toString().replace("-", "").take(8)}"

        internal fun generateSessionId(): String =
            "sess-${System.currentTimeMillis()}-${UUID.randomUUID().toString().replace("-", "").take(8)}"
    }
}
