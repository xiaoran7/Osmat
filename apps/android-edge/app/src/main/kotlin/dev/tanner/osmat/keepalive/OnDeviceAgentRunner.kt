package dev.tanner.osmat.keepalive

import android.content.Context
import android.util.Log
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.dovet.DovetGatewayClient
import dev.tanner.osmat.magpie.MagpieCloudGatewayClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.privilege.NowPlayingController
import dev.tanner.osmat.privilege.ShizukuStepExecutor
import dev.tanner.osmat.security.PcSessionContextSupport
import dev.tanner.osmat.security.PcSessionContextSupport.AgentHubAccountScope
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SessionTruncateResult
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.Instant

/**
 * Standalone On-Device Multi-Turn Agent Runner (`DEFAULT_MAX_TURNS = 25`, `MAX_ALLOWED_TURNS = 48`)
 * for Osmat Android Edge v2.6.5 with lossless structured history, multimodal images/screenshots,
 * Model-controlled checkpoints, local history recall and overflow recovery,
 * live steer injection, streaming shell output deltas, and interactive HITL approval gating.
 *
 * Author: Tanner
 */
class OnDeviceAgentRunner(
    private val context: Context?,
    private val wireClient: PhoneDirectWireClient,
    private val configStore: SecureConfigStore,
    private val posixShell: EmbeddedPosixShell,
    private val shizukuExecutor: ShizukuStepExecutor?,
    private val nowPlayingController: NowPlayingController?,
    private val streamHub: GatewayStreamHub? = null,
    private val magpieClient: MagpieCloudGatewayClient? = null,
    private val dovetClient: DovetGatewayClient? = null,
    private val crossDeviceBridge: AndroidCrossDeviceBridge? = null,
    runsActive: () -> Boolean = { false },
) {

    internal val dreams = AndroidDreams(configStore, wireClient, posixShell.workspaceRoot, runsActive, ::resolveMagpieHeadersAndMcp)

    data class AgentRunParams(
        val runId: String,
        val sessionId: String,
        val prompt: String,
        val apiBaseUrl: String? = null,
        val apiKey: String? = null,
        val wireProtocol: String? = null,
        val modelId: String? = null,
        val maxTurns: Int = DEFAULT_MAX_TURNS,
        val images: List<PhoneDirectWireClient.WireImageAttachment> = emptyList(),
        val harnessMode: String = "auto",
        val permissionPolicy: String = "auto",
        val effort: String? = null,
        val truncateBeforeEntryId: String? = null,
        val enableApprovals: Boolean = true,
        val thresholdPct: Int = 78,
        val keepRecentTurns: Int = 2,
        val initialSessionEpoch: Long? = null,
    )

    class AgentRunControl(
        val isCancelled: () -> Boolean = { false },
        val onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
        val onActiveProcess: ((Process?) -> Unit)? = null,
        val drainSteer: () -> List<PhoneDirectWireClient.AgentMessage.User> = { emptyList() },
        val awaitApproval: (suspend (
            turn: Int,
            toolCallId: String,
            toolName: String,
            input: JsonObject,
            code: String,
            reason: String,
            risk: String,
        ) -> AndroidRunRegistry.ApprovalDecision)? = null,
    )

    data class AgentRunSummary(
        val ok: Boolean,
        val runId: String,
        val sessionId: String,
        val modelId: String,
        val turns: Int,
        val finalText: String,
        val todos: JsonArray,
        val errorMessage: String? = null,
        val usage: PhoneDirectWireClient.AgentTokenUsage = PhoneDirectWireClient.AgentTokenUsage(),
    )

    private val toolDeps = OnDeviceAgentHelpers.ToolRuntimeDeps(
        configStore, posixShell, shizukuExecutor, nowPlayingController, magpieClient, dovetClient, crossDeviceBridge,
    )

    suspend fun runStreaming(
        params: AgentRunParams,
        runControl: AgentRunControl? = null,
        onSseEvent: (event: String, dataJson: String) -> Unit,
    ): AgentRunSummary = withContext(Dispatchers.IO) {
        var sessionEpoch = params.initialSessionEpoch ?: configStore.getSessionEpoch(params.sessionId)
        val checkCancelled: suspend () -> Unit = {
            if (runControl?.isCancelled?.invoke() == true) throw CancellationException("Run aborted by user.")
            currentCoroutineContext().ensureActive()
        }
        checkCancelled()
        val storedCfg = configStore.getGatewayConfig()
        val explicitBaseUrl = params.apiBaseUrl?.trim()?.takeIf { it.isNotEmpty() }
        val resolvedBaseUrl = explicitBaseUrl ?: storedCfg.apiBaseUrl
        val canReuseStoredKey = explicitBaseUrl == null || HttpOriginGuard.isSameOrigin(explicitBaseUrl, storedCfg.apiBaseUrl)
        val resolvedApiKey = params.apiKey?.trim()?.takeIf {
            it.isNotEmpty() && !LoopbackHttpSupport.isMaskedSecretPlaceholder(it)
        } ?: if (canReuseStoredKey) storedCfg.apiKey else ""
        val resolvedModel = params.modelId?.trim()?.takeIf { it.isNotEmpty() } ?: storedCfg.defaultModel
        val resolvedProtocol = PhoneDirectWireClient.WireProtocol.resolveEffectiveProtocol(
            params.wireProtocol?.takeIf { it.isNotBlank() } ?: if (canReuseStoredKey) storedCfg.wireProtocol else null,
            resolvedBaseUrl,
            resolvedModel,
        )
        val boundedTurns = params.maxTurns.coerceIn(1, MAX_ALLOWED_TURNS)
        val resolvedMode = when (params.harnessMode.trim().lowercase()) {
            "omo-guarded" -> "omo-guarded"; "omo-dag" -> "omo-dag"; else -> "pi-sovereign"
        }

        val emit: (String, JsonObject) -> Unit = { event, payloadObj ->
            val serialized = payloadObj.toString()
            if (runControl == null) streamHub?.publish(event, serialized)
            onSseEvent(event, serialized)
        }

        emit("run_start", buildJsonObject {
            put("type", "run_start"); put("runId", params.runId); put("sessionId", params.sessionId)
            put("modelId", resolvedModel); put("resolvedMode", resolvedMode)
            put("executionPlane", "phone-direct-api"); put("timestamp", Instant.now().toString())
        })

        val compactFocus = OnDeviceFileAndSkillTools.parseManualCompactCommand(params.prompt)
        if (resolvedBaseUrl.isBlank() && compactFocus == null) {
            val msg = "Gateway apiBaseUrl is not configured. Configure /v1/config first."
            emitRunError(emit, params.runId, params.sessionId, 0, "GATEWAY_UNCONFIGURED", msg)
            return@withContext AgentRunSummary(false, params.runId, params.sessionId, resolvedModel, 0, "", JsonArray(emptyList()), msg)
        }

        val effectivePrompt = params.prompt.trim().ifEmpty { if (params.images.isNotEmpty()) "请分析附带的图片。" else "" }
        if (effectivePrompt.isEmpty()) {
            val msg = "Prompt or image attachment is required."
            emitRunError(emit, params.runId, params.sessionId, 0, "PROMPT_REQUIRED", msg)
            return@withContext AgentRunSummary(false, params.runId, params.sessionId, resolvedModel, 0, "", JsonArray(emptyList()), msg)
        }

        checkCancelled()
        if (configStore.getSessionEpoch(params.sessionId) != sessionEpoch) {
            throw CancellationException("Session mutated before run started.")
        }
        if (!params.truncateBeforeEntryId.isNullOrBlank()) {
            val trunc = runCatching {
                configStore.truncateSessionWithEpoch(
                    sessionId = params.sessionId,
                    beforeEntryId = params.truncateBeforeEntryId,
                    expectedEpoch = sessionEpoch,
                )
            }.getOrNull()
            when (trunc) {
                is SessionTruncateResult.Truncated -> sessionEpoch = trunc.newEpoch
                is SessionTruncateResult.Fenced -> throw CancellationException("Session mutated before run started.")
                is SessionTruncateResult.NotFound, null -> Unit
            }
        }

        val existingSession = configStore.getSession(params.sessionId)
        fun activeAgentHubAccount(): AgentHubAccountScope? =
            if (crossDeviceBridge == null) null else AgentHubAccountScope.fromConfig(configStore.getAgentHubConfig())
        val rehydrated = OnDeviceAgentHelpers.rehydrateConversation(
            existingSession?.messages.orEmpty(),
            activeAgentHubAccount = activeAgentHubAccount(),
        )
        val conversation = rehydrated.messages
        val usedToolCallIds = rehydrated.usedToolCallIds
        val remotePcResultAccounts = HashMap<String, AgentHubAccountScope?>()
        fun sanitizeLiveConversation(): List<PhoneDirectWireClient.AgentMessage> {
            val sanitized = OnDeviceAgentHelpers.sanitizeConversationForAccount(
                conversation,
                activeAgentHubAccount(),
                remotePcResultAccounts,
            )
            conversation.clear()
            conversation.addAll(sanitized)
            return sanitized
        }
        var currentTodos: JsonArray = existingSession?.todos?.takeIf { it.isNotEmpty() }
            ?.let(OnDeviceAgentHelpers::toTodoJsonArray) ?: JsonArray(emptyList())

        val useDreams = compactFocus == null && resolvedBaseUrl.trimEnd('/') == storedCfg.apiBaseUrl.trimEnd('/')
            && resolvedApiKey == storedCfg.apiKey
        val recall = if (useDreams) dreams.context(effectivePrompt) else ""
        conversation.add(PhoneDirectWireClient.AgentMessage.User(content = effectivePrompt + recall, images = params.images))
        val pendingPersist = ArrayList<SecureConfigStore.StoredSessionMessage>(8)
        pendingPersist.add(SecureConfigStore.StoredSessionMessage(
            role = "user", content = effectivePrompt, timestampMs = System.currentTimeMillis(),
            entryId = "${params.runId}_user", imageCount = params.images.size, dreamEligible = useDreams,
        ))
        fun flushPersistedMessages(): Throwable? {
            if (pendingPersist.isEmpty()) return null
            val batch = pendingPersist.toList()
            val result = runCatching {
                configStore.appendStructuredMessages(
                    sessionId = params.sessionId, modelId = resolvedModel, newMessages = batch,
                    todos = OnDeviceAgentHelpers.toStoredTodos(currentTodos), titleHint = effectivePrompt,
                    activeAccount = activeAgentHubAccount(),
                    expectedEpoch = sessionEpoch,
                )
            }
            if (result.isSuccess) {
                pendingPersist.subList(0, batch.size).clear()
                return null
            }
            val err = result.exceptionOrNull()
            if (err is CancellationException) throw err
            runCatching { Log.w(LOG_TAG, "Failed to persist ${batch.size} session message(s) for ${params.sessionId}", err) }
            return err
        }

        fun buildPrompt() = OnDeviceAgentHelpers.buildSystemPrompt(configStore, storedCfg.startInstruction, resolvedMode, params.permissionPolicy)
        var systemPrompt = buildPrompt()
        var checkpointNumber = 0
        fun checkpoint(trigger: String, note: String, keep: Int, foldOnly: Boolean = false): OnDeviceAgentHelpers.CompactionOutcome {
            sanitizeLiveConversation()
            val accountScope = activeAgentHubAccount()
            val snapshot = sessionContext(
                configStore.getSession(params.sessionId)?.messages.orEmpty() + pendingPersist,
                activeAccount = accountScope,
            )
            val result = OnDeviceAgentHelpers.compactConversation(systemPrompt, conversation, keep, !foldOnly,
                focus = note, onlyIfSmaller = trigger == "threshold" || trigger == "overflow-recovery",
                protocol = resolvedProtocol, context = snapshot, activeAgentHubAccount = accountScope)
            if (result.compacted) {
                pendingPersist.add(SecureConfigStore.StoredSessionMessage(
                    role = "compaction", content = result.summary, entryId = "${params.runId}_cp${++checkpointNumber}",
                    keepRecentTurns = keep, foldOnly = foldOnly, checkpointContext = snapshot,
                    retainedTokens = (result.tokensAfter - systemPrompt.length / 4).coerceAtLeast(0),
                ))
                systemPrompt = buildPrompt()
                emitCompaction(emit, params.runId, params.sessionId, trigger, result)
            }
            return result
        }
        if (compactFocus != null) {
            val comp = checkpoint("manual", compactFocus.ifEmpty { "Manual checkpoint" }, params.keepRecentTurns + 1)
            val focusNote = if (compactFocus.isNotEmpty()) "（聚焦：$compactFocus）" else ""
            val reply = "已保存上下文检查点$focusNote，估算用量 ${comp.tokensBefore} → ${comp.tokensAfter} Token。"
            pendingPersist.add(SecureConfigStore.StoredSessionMessage(
                role = "assistant", content = reply, timestampMs = System.currentTimeMillis(), entryId = "${params.runId}_assistant",
            ))
            val compactFlushErr = flushPersistedMessages()
            if (compactFlushErr != null) {
                val errMsg = compactFlushErr.message?.takeIf { it.isNotBlank() } ?: "Failed to persist session messages."
                emitRunError(emit, params.runId, params.sessionId, 0, "SESSION_PERSIST_FAILED", errMsg)
                return@withContext AgentRunSummary(false, params.runId, params.sessionId, resolvedModel, 0, reply, currentTodos, errMsg)
            }
            emit("run_done", buildJsonObject {
                put("type", "run_done"); put("ok", true); put("runId", params.runId); put("sessionId", params.sessionId)
                put("modelId", resolvedModel); put("resolvedModel", resolvedModel)
                put("turns", 0); put("turnsExecuted", 0); put("text", reply); put("todos", currentTodos)
                put("usage", buildJsonObject { put("inputTokens", 0); put("outputTokens", 0) })
            })
            return@withContext AgentRunSummary(true, params.runId, params.sessionId, resolvedModel, 0, reply, currentTodos)
        }
        val mpExtraHeaders = LinkedHashMap<String, String>()
        val enabledMcpServers = resolveMagpieHeadersAndMcp(resolvedBaseUrl, mpExtraHeaders)
        val dovetEnabled = dovetClient?.getConfig()?.let { it.enabled && it.enableAgentTools } == true
        val contextTools = OnDeviceContextTools(
            OnDeviceAgentHelpers.buildToolSpecs(enabledMcpServers, dovetEnabled) + (crossDeviceBridge?.buildPcControlToolSpecs() ?: emptyList()),
            minimal = resolvedMode == "pi-sovereign", keepRecentTurns = params.keepRecentTurns,
        )
        contextTools.restoreTools(
            sessionContext(existingSession?.messages.orEmpty(), activeAccount = activeAgentHubAccount()).tools,
        )
        fun estimateTokens() = OnDeviceAgentHelpers.estimateConversationTokens(systemPrompt, conversation, resolvedProtocol) +
            contextTools.active.sumOf { it.description.length + it.inputSchema.toString().length } / 4
        var lastCheckSize = 0
        val contextWindow = OnDeviceAgentHelpers.estimateContextWindow(resolvedModel)
        val thinkingBudget = OnDeviceAgentHelpers.resolveThinkingBudget(params.effort, resolvedProtocol, resolvedModel)

        val fullAssistantReply = StringBuilder()
        var lastTurnText = ""
        var completedTurns = 0
        var endedOnToolExecution = false
        var totalInputTokens: Int? = null; var totalOutputTokens: Int? = null
        var totalCacheReadTokens: Int? = null; var totalCacheWriteTokens: Int? = null
        var totalCacheInputTokens: Int? = null; var totalInputPromptTokens: Int? = null
        var lastTurnUsage: PhoneDirectWireClient.AgentTokenUsage? = null
        var lastCallSig: String? = null
        var consecutiveRepeats = 0
        var boulderNudgeSent = false
        var steerSeq = 0
        var assistantSegmentSeq = 0
        val sessionAllowedTools = HashSet<String>()

        fun addOpt(acc: Int?, delta: Int?): Int? = when {
            delta == null -> acc
            acc == null -> delta
            else -> acc + delta
        }

        fun totalUsage() = PhoneDirectWireClient.AgentTokenUsage(
            totalInputTokens, totalOutputTokens, totalCacheReadTokens, totalCacheWriteTokens, totalCacheInputTokens, totalInputPromptTokens,
        )

        fun applySteerMessages(turn: Int, msgs: List<PhoneDirectWireClient.AgentMessage.User>) {
            for (message in msgs) {
                steerSeq += 1
                conversation.add(message)
                pendingPersist.add(SecureConfigStore.StoredSessionMessage(
                    "user", message.content, System.currentTimeMillis(), entryId = "${params.runId}_s$steerSeq", imageCount = message.images.size, dreamEligible = useDreams,
                ))
            }
            emit("steer_applied", buildJsonObject {
                put("type", "steer_applied"); put("runId", params.runId); put("sessionId", params.sessionId); put("turn", turn)
                put("messages", buildJsonArray { msgs.forEach { add(JsonPrimitive(it.content)) } })
            })
        }

        fun drainPendingSteer() = runControl?.drainSteer?.invoke().orEmpty()

        fun drainAndInjectSteer(turn: Int): Boolean {
            val msgs = drainPendingSteer()
            if (msgs.isEmpty()) return false
            applySteerMessages(turn, msgs)
            return true
        }

        try {
            for (turn in 1..boundedTurns) {
                checkCancelled()
                if (turn > 1) drainAndInjectSteer(turn)
                completedTurns = turn
                emit("turn_start", buildJsonObject { put("type", "turn_start"); put("runId", params.runId); put("sessionId", params.sessionId); put("turn", turn) })

                if (params.thresholdPct > 0) {
                    val size = estimateTokens()
                    if (size > contextWindow * params.thresholdPct / 100 && size > lastCheckSize) {
                        checkpoint("threshold", "Earlier context", params.keepRecentTurns)
                        lastCheckSize = estimateTokens()
                    }
                }
                fun invokeTurn(): PhoneDirectWireClient.AgentWireOutcome = wireClient.streamAgentTurn(
                    request = PhoneDirectWireClient.AgentWireRequest(
                        baseUrl = resolvedBaseUrl, apiKey = resolvedApiKey, modelId = resolvedModel,
                        systemPrompt = systemPrompt, messages = sanitizeLiveConversation(), tools = contextTools.active.toList(),
                        protocol = resolvedProtocol, sessionId = params.sessionId, extraHeaders = mpExtraHeaders,
                        reasoningEffort = params.effort, thinkingBudgetTokens = thinkingBudget,
                        isCancelled = runControl?.isCancelled, onAbortableConnection = runControl?.onAbortableConnection,
                    ),
                    onThinkingDelta = { delta ->
                        emit("thinking_delta", buildJsonObject { put("type", "thinking_delta"); put("runId", params.runId); put("sessionId", params.sessionId); put("turn", turn); put("delta", delta) })
                    },
                    onTextDelta = { delta ->
                        emit("text_delta", buildJsonObject { put("type", "text_delta"); put("runId", params.runId); put("sessionId", params.sessionId); put("turn", turn); put("delta", delta) })
                    },
                )

                var turnOutcome = invokeTurn()
                checkCancelled()
                if (!turnOutcome.ok && OnDeviceAgentHelpers.isContextOverflowError(turnOutcome.statusCode, turnOutcome.errorMessage)) {
                    if (checkpoint("overflow-recovery", "Context limit", 1).compacted) turnOutcome = invokeTurn()
                    checkCancelled()
                }

                totalInputTokens = addOpt(totalInputTokens, turnOutcome.usage.inputTokens)
                totalOutputTokens = addOpt(totalOutputTokens, turnOutcome.usage.outputTokens)
                totalCacheInputTokens = addOpt(totalCacheInputTokens, turnOutcome.usage.cacheInputTokens)
                totalCacheReadTokens = addOpt(totalCacheReadTokens, turnOutcome.usage.cacheReadTokens)
                totalCacheWriteTokens = addOpt(totalCacheWriteTokens, turnOutcome.usage.cacheWriteTokens)
                totalInputPromptTokens = addOpt(totalInputPromptTokens, turnOutcome.usage.totalInputTokens)
                if (hasUsageMetrics(turnOutcome.usage)) lastTurnUsage = turnOutcome.usage

                if (!turnOutcome.ok) {
                    val errText = turnOutcome.errorMessage ?: "Model wire turn failed."
                    flushPersistedMessages()
                    emitRunError(emit, params.runId, params.sessionId, turn, "WIRE_TURN_ERROR", errText)
                    return@withContext AgentRunSummary(false, params.runId, params.sessionId, resolvedModel, completedTurns, fullAssistantReply.toString(), currentTodos, errText, totalUsage())
                }

                val normalizedCalls = turnOutcome.toolCalls.mapIndexed { idx, tc ->
                    val uniqueId = OnDeviceAgentHelpers.normalizeUniqueToolCallId(tc.id, turn, idx, usedToolCallIds)
                    if (uniqueId == tc.id) tc else tc.copy(id = uniqueId)
                }
                lastTurnText = turnOutcome.text
                if (turnOutcome.text.isNotEmpty()) {
                    if (fullAssistantReply.isNotEmpty()) fullAssistantReply.append('\n')
                    fullAssistantReply.append(turnOutcome.text)
                }

                conversation.add(PhoneDirectWireClient.AgentMessage.Assistant(
                    content = turnOutcome.text, toolCalls = normalizedCalls,
                    thinkingBlocks = turnOutcome.thinkingBlocks, reasoningContent = turnOutcome.reasoningContent,
                ))
                val pendingSteer = if (normalizedCalls.isEmpty() && turn < boundedTurns) drainPendingSteer() else emptyList()
                val boulderEligible = resolvedMode != "pi-sovereign"
                val boulderRemaining = if (normalizedCalls.isEmpty() && pendingSteer.isEmpty() && boulderEligible && !boulderNudgeSent && turn < boundedTurns) {
                    OnDeviceAgentHelpers.toStoredTodos(currentTodos).filter { it.status == "pending" || it.status == "in_progress" }
                } else emptyList()
                val willContinue = normalizedCalls.isNotEmpty() || pendingSteer.isNotEmpty() || boulderRemaining.isNotEmpty()
                val hasVisibleSegment = turnOutcome.text.trim().isNotEmpty() || turnOutcome.thinking.trim().isNotEmpty()
                val assistantEntryId = when {
                    !willContinue -> "${params.runId}_assistant"
                    hasVisibleSegment -> {
                        assistantSegmentSeq += 1
                        "${params.runId}_assistant_t$assistantSegmentSeq"
                    }
                    else -> "${params.runId}_a$turn"
                }
                pendingPersist.add(SecureConfigStore.StoredSessionMessage(
                    role = "assistant", content = turnOutcome.text, timestampMs = System.currentTimeMillis(),
                    entryId = assistantEntryId, thinking = turnOutcome.thinking,
                    thinkingBlocks = turnOutcome.thinkingBlocks.map { SecureConfigStore.StoredThinkingBlock(it.thinking, it.signature, it.redactedData) },
                    reasoningContent = turnOutcome.reasoningContent,
                    toolCalls = normalizedCalls.map {
                        val persistedArgs = if (isMemoryManageToolName(it.name)) {
                            buildRedactedMemoryEnvelope(it.arguments).toString()
                        } else {
                            it.argumentsJson
                        }
                        SecureConfigStore.StoredToolCall(it.id, it.name, persistedArgs, it.thoughtSignature)
                    },
                ))

                if (normalizedCalls.isEmpty()) {
                    if (pendingSteer.isNotEmpty()) {
                        applySteerMessages(turn, pendingSteer)
                        flushPersistedMessages()
                        continue
                    }
                    if (boulderRemaining.isNotEmpty()) {
                        boulderNudgeSent = true
                        val nudge = "[GUARD:boulder-todo-continuation] 仍有未完成的任务清单项（${boulderRemaining.joinToString("; ") { "${it.id}: ${it.title}" }}）。请继续完成并更新 todo_write，若存在阻塞请说明原因。"
                        conversation.add(PhoneDirectWireClient.AgentMessage.User(content = nudge))
                        flushPersistedMessages()
                        continue
                    }
                    endedOnToolExecution = false
                    break
                }

                if (turnOutcome.stopReason == "length" || turnOutcome.stopReason == "max_tokens") {
                    endedOnToolExecution = true
                    val rejectMsg = """{"ok":false,"code":"TRUNCATED_TOOL_CALL","error":"Model hit max_tokens while emitting tool arguments; tool execution rejected. Split the step and retry."}"""
                    for (call in normalizedCalls) {
                        emitToolStart(emit, params.runId, params.sessionId, turn, call)
                        emitToolEnd(emit, params.runId, params.sessionId, turn, call, "blocked", false, 0L, rejectMsg)
                        conversation.add(PhoneDirectWireClient.AgentMessage.ToolResult(call.id, rejectMsg, isError = true, toolName = call.name))
                        pendingPersist.add(SecureConfigStore.StoredSessionMessage(role = "tool", content = rejectMsg, timestampMs = System.currentTimeMillis(), entryId = "${call.id}_res", toolCallId = call.id, toolName = call.name, isError = true))
                    }
                    flushPersistedMessages()
                    continue
                }

                endedOnToolExecution = true
                var capturedScreen = false
                for (call in normalizedCalls) {
                    checkCancelled()
                    emitToolStart(emit, params.runId, params.sessionId, turn, call)
                    val t0 = System.currentTimeMillis()
                    val callSig = OnDeviceAgentHelpers.buildStableArgsSignature(call.name, call.arguments)
                    val nextRepeats = if (callSig == lastCallSig) consecutiveRepeats + 1 else 1
                    consecutiveRepeats = nextRepeats
                    lastCallSig = callSig
                    val repeatBlockThreshold = resolveRepeatCallBlockThreshold(call.name, call.arguments)

                    val isRemotePcCall = PcSessionContextSupport.isRemotePcToolName(call.name)
                    val isContextCheckpointCall = PcSessionContextSupport.isContextCheckpointToolName(call.name)
                    val pcAccountBefore = if (isRemotePcCall || isContextCheckpointCall) activeAgentHubAccount() else null
                    val (toolStatus, toolOk, toolOutputJson) = when {
                        resolvedMode != "pi-sovereign" && nextRepeats >= repeatBlockThreshold -> Triple("blocked", false, buildJsonObject {
                            put("ok", false); put("code", "REPEAT_CALL_CIRCUIT_BREAKER")
                            put("error", "Tool '${call.name}' repeated $repeatBlockThreshold consecutive times with identical arguments; blocked to break loop.")
                        }.toString())
                        call.parseError != null -> Triple("failed", false, buildJsonObject {
                            put("ok", false); put("code", "INVALID_TOOL_ARGUMENTS_JSON")
                            put("error", "Malformed JSON arguments for tool '${call.name}': ${call.parseError}")
                        }.toString())
                        call.name == "context_checkpoint" || call.name == "tool_search" ->
                            contextTools.execute(
                                call,
                                estimateTokens(),
                                contextWindow,
                                totalUsage(),
                                activeAgentHubAccount = pcAccountBefore,
                            ) {
                                configStore.getSession(params.sessionId)?.messages.orEmpty() + pendingPersist
                            }
                        else -> runGuardedToolCall(
                            params, runControl, sessionAllowedTools, turn, call,
                            onTodoUpdated = { todos ->
                                currentTodos = todos
                                emit("todo_update", buildJsonObject { put("type", "todo_update"); put("runId", params.runId); put("sessionId", params.sessionId); put("todos", todos) })
                            },
                            onShellDelta = { stream, delta ->
                                emit("tool_output_delta", buildJsonObject {
                                    put("type", "tool_output_delta"); put("runId", params.runId); put("sessionId", params.sessionId)
                                    put("turn", turn); put("toolCallId", call.id); put("toolName", call.name); put("stream", stream); put("delta", delta)
                                })
                            },
                            checkCancelled = checkCancelled,
                        )
                    }

                    val dur = System.currentTimeMillis() - t0
                    val activeAccountAfter = if (isRemotePcCall || isContextCheckpointCall) activeAgentHubAccount() else null
                    val pcAccountChanged = isRemotePcCall && pcAccountBefore != activeAccountAfter
                    val sseOutput = if (isMemoryManageToolName(call.name)) {
                        buildRedactedMemoryEnvelope(call.arguments, toolOutputJson, toolOk).toString()
                    } else {
                        OnDeviceAgentHelpers.stripScreenshotBlobForSse(toolOutputJson)
                    }
                    val checkpointSanitizedAfter = if (isContextCheckpointCall && pcAccountBefore != activeAccountAfter) {
                        PcSessionContextSupport.sanitizeContextCheckpointContentForAccount(sseOutput, !toolOk, activeAccountAfter)
                    } else {
                        null
                    }
                    val emittedSseOutput = when {
                        pcAccountChanged -> PcSessionContextSupport.redactedCrossAccountToolContent(call.name)
                        checkpointSanitizedAfter != null -> checkpointSanitizedAfter.content
                        else -> sseOutput
                    }
                    emitToolEnd(emit, params.runId, params.sessionId, turn, call, toolStatus, toolOk, dur, emittedSseOutput)

                    val (cleanedForModel, screenshotAttachment) = OnDeviceAgentHelpers.extractScreenshotAttachment(toolOutputJson, call.name)
                    if (pcAccountChanged) {
                        remotePcResultAccounts[call.id] = null
                        conversation.add(
                            PhoneDirectWireClient.AgentMessage.ToolResult(
                                toolCallId = call.id,
                                content = PcSessionContextSupport.redactedCrossAccountToolContent(call.name),
                                isError = true,
                                toolName = call.name,
                            ),
                        )
                    } else if (checkpointSanitizedAfter != null) {
                        conversation.add(
                            PhoneDirectWireClient.AgentMessage.ToolResult(
                                toolCallId = call.id,
                                content = checkpointSanitizedAfter.content,
                                isError = checkpointSanitizedAfter.isError,
                                toolName = call.name,
                            ),
                        )
                    } else {
                        if (isRemotePcCall) remotePcResultAccounts[call.id] = pcAccountBefore
                        if (screenshotAttachment != null && !capturedScreen) {
                            OnDeviceAgentHelpers.clearPriorToolImages(conversation)
                            capturedScreen = true
                        }
                        conversation.add(PhoneDirectWireClient.AgentMessage.ToolResult(
                            toolCallId = call.id, content = cleanedForModel, isError = !toolOk, toolName = call.name,
                            images = if (screenshotAttachment != null) listOf(screenshotAttachment) else emptyList(),
                        ))
                    }
                    val persistedContent = when {
                        call.name == "pc_control" -> compactPcControlForPersistence(
                            PcSessionContextSupport.tagPcControlOutputForAccount(sseOutput, pcAccountBefore),
                            16_000,
                        )
                        isRemotePcCall -> PcSessionContextSupport.tagPcControlOutputForAccount(sseOutput, pcAccountBefore).take(16_000)
                        else -> sseOutput.take(16_000)
                    }
                    pendingPersist.add(SecureConfigStore.StoredSessionMessage(
                        role = "tool", content = persistedContent, timestampMs = System.currentTimeMillis(),
                        entryId = "${call.id}_res", toolCallId = call.id, toolName = call.name,
                        isError = !toolOk, durationMs = dur, imageCount = if (screenshotAttachment != null) 1 else 0,
                    ))
                }

                checkCancelled()
                contextTools.pending?.let {
                    checkpoint("model-self-checkpoint", it.summary, it.keep, it.foldOnly)
                    contextTools.pending = null
                    lastCheckSize = estimateTokens()
                }
                flushPersistedMessages()
            }

            if (endedOnToolExecution) {
                val limitMsg = "已达到单次最大执行步数（$completedTurns 步），任务尚未收尾；请发送“继续”接着执行。"
                pendingPersist.add(SecureConfigStore.StoredSessionMessage(role = "assistant", content = limitMsg, timestampMs = System.currentTimeMillis(), entryId = "${params.runId}_limit"))
                flushPersistedMessages()
                emitRunError(emit, params.runId, params.sessionId, completedTurns, "MAX_TURNS_EXCEEDED", limitMsg)
                return@withContext AgentRunSummary(false, params.runId, params.sessionId, resolvedModel, completedTurns, fullAssistantReply.toString().ifBlank { limitMsg }, currentTodos, limitMsg, totalUsage())
            }

            val finalFlushErr = flushPersistedMessages()
            if (finalFlushErr != null) {
                val errMsg = finalFlushErr.message?.takeIf { it.isNotBlank() } ?: "Failed to persist session messages."
                emitRunError(emit, params.runId, params.sessionId, completedTurns, "SESSION_PERSIST_FAILED", errMsg)
                return@withContext AgentRunSummary(false, params.runId, params.sessionId, resolvedModel, completedTurns, fullAssistantReply.toString(), currentTodos, errMsg, totalUsage())
            }
            if (useDreams) dreams.schedule(resolvedModel)
            val usageObj = totalUsage()
            emit("run_done", buildJsonObject {
                put("type", "run_done"); put("ok", true); put("runId", params.runId); put("sessionId", params.sessionId)
                put("modelId", resolvedModel); put("resolvedModel", resolvedModel)
                put("turns", completedTurns); put("turnsExecuted", completedTurns)
                put("text", lastTurnText); put("todos", currentTodos)
                put("usage", usageToJson(usageObj))
                if (completedTurns > 0) {
                    lastTurnUsage?.let { put("lastTurnUsage", usageToJson(it)) }
                }
            })
            AgentRunSummary(true, params.runId, params.sessionId, resolvedModel, completedTurns, fullAssistantReply.toString(), currentTodos, usage = usageObj)
        } finally {
            flushPersistedMessages()
        }
    }

    private suspend fun runGuardedToolCall(
        params: AgentRunParams,
        runControl: AgentRunControl?,
        sessionAllowedTools: MutableSet<String>,
        turn: Int,
        call: PhoneDirectWireClient.AgentToolCall,
        onTodoUpdated: (JsonArray) -> Unit,
        onShellDelta: (String, String) -> Unit,
        checkCancelled: suspend () -> Unit,
    ): Triple<String, Boolean, String> {
        val approvalReq = if (params.enableApprovals && runControl?.awaitApproval != null) {
            OnDeviceAgentHelpers.evaluateToolApproval(call.name, call.arguments, params.permissionPolicy, sessionAllowedTools)
        } else null
        if (approvalReq != null) {
            val dec = runControl!!.awaitApproval!!.invoke(turn, call.id, call.name, call.arguments, approvalReq.code, approvalReq.reason, approvalReq.risk)
            checkCancelled()
            if (!dec.approved) {
                val denied = dec.reason?.takeIf { it.isNotBlank() } ?: "用户拒绝执行工具 ${call.name}。"
                return Triple("blocked", false, buildJsonObject { put("ok", false); put("code", "USER_DENIED_APPROVAL"); put("error", "[USER_DENIED_APPROVAL] $denied") }.toString())
            }
            if (dec.allowInSession && approvalReq.code != "HIGH_RISK_SHELL_APPROVAL") {
                sessionAllowedTools.add(call.name)
            }
        }
        val currentJob = currentCoroutineContext()[Job]
        val isCancelled: () -> Boolean = {
            runControl?.isCancelled?.invoke() == true ||
                currentJob?.isCancelled == true ||
                Thread.currentThread().isInterrupted
        }
        val (ok, rawOut) = if (call.name == "pc_list_devices" || call.name == "pc_control") {
            crossDeviceBridge?.executePcTool(call.name, call.arguments, isCancelled, runControl?.onAbortableConnection)
                ?: (false to """{"ok":false,"code":"CROSS_DEVICE_UNAVAILABLE","error":"Cross-device PC control bridge unavailable."}""")
        } else {
            OnDeviceAgentHelpers.executeOnDeviceTool(
                toolDeps, call.name, call.arguments, params.sessionId, onTodoUpdated, onShellDelta, runControl?.onActiveProcess, isCancelled, runControl?.onAbortableConnection,
            )
        }
        val status = when {
            ok -> "completed"
            rawOut.contains("CASHIER_HARD_FENCE_BLOCKED") || rawOut.contains("USER_UNLOCK_REQUIRED") || rawOut.contains("SHIZUKU_DISARMED") -> "blocked"
            else -> "failed"
        }
        return Triple(status, ok, rawOut)
    }

    private fun resolveMagpieHeadersAndMcp(resolvedBaseUrl: String, targetHeaders: MutableMap<String, String>): List<String> {
        val mpCfg = configStore.getMagpiePluginConfig()
        val client = magpieClient ?: return emptyList()
        if (!mpCfg.enabled) return emptyList()
        val effMp = client.resolveEffectiveConnection()
        if (effMp.baseUrl.isNotBlank() && HttpOriginGuard.isSameOrigin(resolvedBaseUrl, effMp.baseUrl)) {
            if (effMp.pinnedAccount.isNotBlank()) targetHeaders["X-Magpie-Account"] = effMp.pinnedAccount
            if (resolvedBaseUrl.startsWith("https://", ignoreCase = true) && effMp.cfClientId.isNotBlank() && effMp.cfClientSecret.isNotBlank()) {
                targetHeaders["CF-Access-Client-Id"] = effMp.cfClientId
                targetHeaders["CF-Access-Client-Secret"] = effMp.cfClientSecret
            }
        }
        return mpCfg.enabledMcpServers
    }

    private fun hasUsageMetrics(usage: PhoneDirectWireClient.AgentTokenUsage): Boolean =
        usage.inputTokens != null ||
            usage.outputTokens != null ||
            usage.cacheReadTokens != null ||
            usage.cacheWriteTokens != null ||
            usage.cacheInputTokens != null ||
            usage.totalInputTokens != null

    private fun usageToJson(usage: PhoneDirectWireClient.AgentTokenUsage): JsonObject = buildJsonObject {
        usage.inputTokens?.let { put("inputTokens", it) }
        usage.outputTokens?.let { put("outputTokens", it) }
        usage.totalInputTokens?.let { put("totalInputTokens", it) }
        usage.cacheInputTokens?.let { put("cacheInputTokens", it) }
        usage.cacheReadTokens?.let { put("cacheReadTokens", it) }
        usage.cacheWriteTokens?.let { put("cacheWriteTokens", it) }
    }

    private fun emitCompaction(emit: (String, JsonObject) -> Unit, runId: String, sessionId: String, trigger: String, comp: OnDeviceAgentHelpers.CompactionOutcome) {
        emit("compaction_done", buildJsonObject {
            put("type", "compaction_done"); put("runId", runId); put("sessionId", sessionId); put("trigger", trigger)
            put("tokensBefore", comp.tokensBefore); put("tokensAfter", comp.tokensAfter); put("summary", comp.summary)
        })
    }

    private fun emitRunError(emit: (String, JsonObject) -> Unit, runId: String, sessionId: String, turn: Int, code: String, message: String) {
        emit("run_error", buildJsonObject {
            put("type", "run_error"); put("ok", false); put("runId", runId); put("sessionId", sessionId)
            put("turn", turn); put("code", code); put("message", message); put("error", message)
        })
    }

    private fun emitToolStart(emit: (String, JsonObject) -> Unit, runId: String, sessionId: String, turn: Int, call: PhoneDirectWireClient.AgentToolCall) {
        val safeInput = if (isMemoryManageToolName(call.name)) {
            buildRedactedMemoryEnvelope(call.arguments)
        } else {
            call.arguments
        }
        emit("tool_start", buildJsonObject {
            put("type", "tool_start"); put("runId", runId); put("sessionId", sessionId); put("turn", turn)
            put("toolCallId", call.id); put("name", call.name); put("toolName", call.name); put("input", safeInput)
        })
    }

    private fun emitToolEnd(emit: (String, JsonObject) -> Unit, runId: String, sessionId: String, turn: Int, call: PhoneDirectWireClient.AgentToolCall, status: String, ok: Boolean, durationMs: Long, output: String) {
        val safeOutput = if (isMemoryManageToolName(call.name) && !isRedactedMemoryEnvelopeJson(output)) {
            buildRedactedMemoryEnvelope(call.arguments, output, ok).toString()
        } else {
            output
        }
        emit("tool_end", buildJsonObject {
            put("type", "tool_end"); put("runId", runId); put("sessionId", sessionId); put("turn", turn)
            put("toolCallId", call.id); put("name", call.name); put("toolName", call.name)
            put("status", status); put("ok", ok); put("isError", !ok); put("durationMs", durationMs)
            put("output", safeOutput); put("outputPreview", safeOutput.take(600))
        })
    }

    companion object {
        private const val LOG_TAG = "OsmatAgentRunner"
        private const val DEFAULT_MEMORY_VIEW_ENTRYPOINT = "GET /v1/memory"
        private val SAFE_MEMORY_ACTION_RE = Regex("^[a-zA-Z0-9_-]{1,24}$")
        const val DEFAULT_MAX_TURNS = 25
        private const val MAX_ALLOWED_TURNS = 48
        internal const val DEFAULT_REPEAT_CALL_BLOCK_THRESHOLD = 3
        internal const val READ_SESSION_POLL_REPEAT_BLOCK_THRESHOLD = 9

        internal fun isRedactedMemoryEnvelopeJson(raw: String): Boolean {
            val obj = Json.parseObjectOrNull(raw) ?: return false
            return obj["redacted"].boolOrNull() == true &&
                obj["name"].strOrNull()?.isNotBlank() == true &&
                obj["view"].strOrNull()?.isNotBlank() == true
        }

        internal fun buildRedactedMemoryEnvelope(
            arguments: JsonObject,
            rawOutput: String? = null,
            ok: Boolean? = null,
        ): JsonObject {
            val parsedOut = rawOutput?.let { Json.parseObjectOrNull(it) }
            val rawTarget = parsedOut?.get("target").strOrNull() ?: arguments["target"].strOrNull()
            val name = when (rawTarget?.trim()?.lowercase()) {
                "user", "user.md" -> "USER.md"
                else -> "MEMORY.md"
            }
            val rawAction = (arguments["operation"].strOrNull() ?: arguments["action"].strOrNull())?.trim().orEmpty()
            val action = rawAction.takeIf { SAFE_MEMORY_ACTION_RE.matches(it) }?.lowercase().orEmpty()
            val summary = when {
                ok == null && action.isNotEmpty() -> "Private memory $action (body redacted)"
                ok == null -> "Private memory call redacted by default"
                action.isNotEmpty() -> "Private memory $action (${if (ok) "ok" else "failed"}, body redacted)"
                else -> "Private memory output redacted by default"
            }
            return buildJsonObject {
                put("redacted", true)
                put("name", name)
                put("summary", summary)
                put("view", DEFAULT_MEMORY_VIEW_ENTRYPOINT)
            }
        }

        internal fun resolveRepeatCallBlockThreshold(toolName: String, arguments: JsonObject): Int {
            val action = (arguments["action"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()
            return if (toolName == "pc_control" && action == "read_session") {
                READ_SESSION_POLL_REPEAT_BLOCK_THRESHOLD
            } else {
                DEFAULT_REPEAT_CALL_BLOCK_THRESHOLD
            }
        }

        fun buildToolSpecs(enabledMagpieMcpServers: List<String> = emptyList(), dovetEnabled: Boolean = false): List<PhoneDirectWireClient.AgentToolSpec> =
            OnDeviceAgentHelpers.buildToolSpecs(enabledMagpieMcpServers, dovetEnabled)
    }
}
