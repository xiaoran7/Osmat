package dev.tanner.osmat.keepalive

import android.content.Context
import android.util.Log
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.dovet.DovetGatewayClient
import dev.tanner.osmat.keepalive.AndroidRunRegistry.SteerBoundary
import dev.tanner.osmat.magpie.MagpieCloudGatewayClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.privilege.NowPlayingController
import dev.tanner.osmat.privilege.ShizukuStepExecutor
import dev.tanner.osmat.security.AndroidKeyPoolRuntime
import dev.tanner.osmat.security.PcSessionContextSupport
import dev.tanner.osmat.security.PcSessionContextSupport.AgentHubAccountScope
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SessionAppendResult
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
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

    internal val dreams = AndroidDreams(
        configStore,
        wireClient,
        posixShell.workspaceRoot,
        runsActive,
        headers = { url, hdrs -> resolveMagpieHeadersAndMcp(url, hdrs) },
    )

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
        val documents: List<WireDocumentAttachment> = emptyList(),
        val harnessMode: String? = null,
        val permissionPolicy: String? = null,
        val effort: String? = null,
        val generationParams: WireGenerationParams? = null,
        val hasExplicitGenerationParams: Boolean = false,
        val modelMaxOutputTokens: Int? = null,
        val assistantInstruction: String? = null,
        val truncateBeforeEntryId: String? = null,
        val enableApprovals: Boolean = true,
        val contextWindow: Int? = null,
        val thresholdPct: Int = 78,
        val keepRecentTurns: Int = 2,
        val initialSessionEpoch: Long? = null,
        val persistModel: Boolean = true,
        val supportsImageInput: Boolean = true,
        val supportsPdfInput: Boolean = true,
    )

    class AgentRunControl(
        val isCancelled: () -> Boolean = { false },
        val onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
        val onActiveProcess: ((Process?) -> Unit)? = null,
        val drainSteer: (SteerBoundary) -> List<PhoneDirectWireClient.AgentMessage.User> = { emptyList() },
        val schedulePromptSuggestion: ((String, suspend () -> String?) -> Unit)? = null,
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

    private val toolDeps = OnDeviceAgentHelpers.ToolRuntimeDeps(configStore, posixShell, shizukuExecutor, nowPlayingController, magpieClient, dovetClient, crossDeviceBridge)

    suspend fun runStreaming(
        params: AgentRunParams,
        runControl: AgentRunControl? = null,
        onSseEvent: (event: String, dataJson: String) -> Unit,
    ): AgentRunSummary = withContext(Dispatchers.IO) {
        var sessionEpoch = params.initialSessionEpoch ?: configStore.getSessionEpoch(params.sessionId)
        val currentJob = currentCoroutineContext()[Job]
        val isWireCancelled: () -> Boolean = {
            runControl?.isCancelled?.invoke() == true ||
                currentJob?.isCancelled == true ||
                Thread.currentThread().isInterrupted
        }
        val checkCancelled: suspend () -> Unit = {
            if (runControl?.isCancelled?.invoke() == true) throw CancellationException("Run aborted by user.")
            currentCoroutineContext().ensureActive()
        }
        checkCancelled()
        val storedCfg = configStore.getGatewayConfig()
        val explicitBaseUrl = params.apiBaseUrl?.trim()?.takeIf { it.isNotEmpty() }
        val resolvedBaseUrl = explicitBaseUrl ?: storedCfg.apiBaseUrl
        val canReuseStoredKey = explicitBaseUrl == null || HttpOriginGuard.isSameOrigin(explicitBaseUrl, storedCfg.apiBaseUrl)
        val keyResolver = AndroidKeyPoolRuntime.createCallerResolver(storedCfg, resolvedBaseUrl, params.apiKey, canReuseStoredKey)
        val preRunSession = configStore.getSession(params.sessionId)
        val resolvedModel = params.modelId?.trim()?.takeIf { it.isNotEmpty() }
            ?: preRunSession?.modelId?.takeIf { it.isNotBlank() }
            ?: storedCfg.defaultModel
        val resolvedProtocol = PhoneDirectWireClient.WireProtocol.resolveEffectiveProtocol(
            params.wireProtocol?.takeIf { it.isNotBlank() } ?: if (canReuseStoredKey) storedCfg.wireProtocol else null,
            resolvedBaseUrl,
            resolvedModel,
        )
        val boundedTurns = params.maxTurns.coerceIn(1, MAX_ALLOWED_TURNS)
        val resolvedMode = OnDeviceToolCatalog.resolveHarnessMode(params.harnessMode, preRunSession?.harnessMode)
        val resolvedPermissionPolicy = OnDeviceToolCatalog.resolvePermissionPolicy(params.permissionPolicy, resolvedMode)
        val resolvedEffort = OnDeviceToolCatalog.resolveEffort(params.effort, preRunSession?.effort)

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
            OnDeviceAgentEventSupport.emitRunError(emit, params.runId, params.sessionId, 0, "GATEWAY_UNCONFIGURED", msg)
            return@withContext AgentRunSummary(false, params.runId, params.sessionId, resolvedModel, 0, "", JsonArray(emptyList()), msg)
        }

        val effectivePrompt = PhoneWireDocuments.resolveDefaultPrompt(params.prompt, params.images.isNotEmpty(), params.documents.isNotEmpty())
        if (effectivePrompt.isEmpty()) {
            val msg = "Prompt or attachment is required."
            OnDeviceAgentEventSupport.emitRunError(emit, params.runId, params.sessionId, 0, "PROMPT_REQUIRED", msg)
            return@withContext AgentRunSummary(false, params.runId, params.sessionId, resolvedModel, 0, "", JsonArray(emptyList()), msg)
        }

        checkCancelled()
        if (configStore.getSessionEpoch(params.sessionId) != sessionEpoch) {
            throw CancellationException("Session mutated before run started.")
        }
        when (val trunc = OnDeviceAgentHelpers.truncateSessionBeforeRun(configStore, params, resolvedModel, sessionEpoch, emit)) {
            is OnDeviceAgentHelpers.PreRunTruncateOutcome.Proceed -> sessionEpoch = trunc.sessionEpoch
            is OnDeviceAgentHelpers.PreRunTruncateOutcome.Failed -> return@withContext trunc.summary
        }

        val existingSession = configStore.getSession(params.sessionId)
        val effectiveGenerationParams = PhoneWireGenerationParams.resolveForRun(
            params.hasExplicitGenerationParams, params.generationParams, existingSession?.generationParams,
        )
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

        fun appendToSession(
            messages: List<SecureConfigStore.StoredSessionMessage>,
            allowedTools: List<String>? = null,
        ): SessionAppendResult = configStore.appendStructuredMessages(
            // An empty override keeps the session's current model under the store's write lock.
            sessionId = params.sessionId, modelId = if (params.persistModel) resolvedModel else "", newMessages = messages,
            todos = OnDeviceAgentHelpers.toStoredTodos(currentTodos), titleHint = effectivePrompt,
            activeAccount = activeAgentHubAccount(), expectedEpoch = sessionEpoch, allowedTools = allowedTools,
            generationParams = effectiveGenerationParams,
            updateGenerationParams = params.persistModel && params.hasExplicitGenerationParams,
            harnessMode = resolvedMode,
        )
        val pendingPersist = ArrayList<SecureConfigStore.StoredSessionMessage>(8)
        fun flushPersistedMessages(abortOnFenced: Boolean = true): Throwable? {
            if (pendingPersist.isEmpty()) return null
            val batch = pendingPersist.toList()
            val result = runCatching { appendToSession(batch) }
            if (result.isSuccess) {
                return when (result.getOrThrow()) {
                    is SessionAppendResult.Appended -> {
                        pendingPersist.subList(0, batch.size).clear()
                        null
                    }
                    is SessionAppendResult.Fenced -> {
                        pendingPersist.clear()
                        if (abortOnFenced) throw CancellationException("Session mutated during run.")
                        null
                    }
                }
            }
            val err = result.exceptionOrNull()
            if (err is CancellationException) throw err
            runCatching { Log.w(LOG_TAG, "Failed to persist ${batch.size} session message(s) for ${params.sessionId}", err) }
            return err
        }

        fun buildPrompt() = OnDeviceAgentHelpers.buildSystemPrompt(configStore, storedCfg.startInstruction, resolvedMode, resolvedPermissionPolicy, params.assistantInstruction.orEmpty())
        var systemPrompt = buildPrompt()
        val usageAcc = OnDeviceAgentEventSupport.RunUsageAccumulator()
        var checkpointNumber = 0
        fun stageCheckpoint(note: String, keep: Int, foldOnly: Boolean = false, overflowRecovery: Boolean = false): OnDeviceCompactionSupport.StagedCompaction {
            sanitizeLiveConversation()
            val accountScope = activeAgentHubAccount()
            val snapshot = sessionContext(
                configStore.getSession(params.sessionId)?.messages.orEmpty() + pendingPersist,
                activeAccount = accountScope,
            )
            return OnDeviceCompactionSupport.stageCompaction(
                systemPrompt = systemPrompt,
                messages = conversation,
                preserveRecentTurns = keep,
                aggressive = !foldOnly,
                focus = note,
                protocol = resolvedProtocol,
                context = snapshot,
                activeAgentHubAccount = accountScope,
                overflowRecovery = overflowRecovery,
            )
        }
        fun commitCheckpoint(
            trigger: String,
            staged: OnDeviceCompactionSupport.StagedCompaction,
        ): OnDeviceAgentHelpers.CompactionOutcome? {
            val committed = OnDeviceCompactionSupport.commitStagedCompaction(
                staged = staged,
                conversation = conversation,
                pendingPersist = pendingPersist,
                entryId = "${params.runId}_cp${checkpointNumber + 1}",
                systemPrompt = systemPrompt,
                isCancelled = isWireCancelled,
            ) ?: return null
            checkpointNumber += 1
            usageAcc.resetThresholdBaseline()
            if (!staged.foldOnly) systemPrompt = buildPrompt()
            OnDeviceAgentEventSupport.emitCompaction(emit, params.runId, params.sessionId, trigger, committed)
            return committed
        }
        fun checkpoint(trigger: String, note: String, keep: Int, foldOnly: Boolean = false): OnDeviceAgentHelpers.CompactionOutcome {
            val staged = stageCheckpoint(note, keep, foldOnly)
            return commitCheckpoint(trigger, staged) ?: staged.toOutcome(compacted = false)
        }
        if (compactFocus != null) {
            val staged = stageCheckpoint(compactFocus.ifEmpty { "Manual checkpoint" }, params.keepRecentTurns)
            val committed = commitCheckpoint("manual", staged)
            val focusNote = if (compactFocus.isNotEmpty()) "（聚焦：$compactFocus）" else ""
            val reply = if (committed != null) {
                "已保存上下文检查点$focusNote，估算用量 ${committed.tokensBefore} → ${committed.tokensAfter} Token。"
            } else {
                "已跳过上下文压缩$focusNote，估算用量未降低（${staged.tokensBefore} → ${staged.tokensAfter} Token），保留现有历史不变。"
            }
            val compactFlushErr = flushPersistedMessages()
            if (compactFlushErr != null) {
                val errMsg = compactFlushErr.message?.takeIf { it.isNotBlank() } ?: "Failed to persist session messages."
                OnDeviceAgentEventSupport.emitRunError(emit, params.runId, params.sessionId, 0, "SESSION_PERSIST_FAILED", errMsg)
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
        val useDreams = resolvedBaseUrl.trimEnd('/') == storedCfg.apiBaseUrl.trimEnd('/') && keyResolver.matchesStoredPool(storedCfg)
        val recall = if (useDreams) dreams.context(effectivePrompt) else ""
        conversation.add(PhoneDirectWireClient.AgentMessage.User(content = effectivePrompt + recall, images = params.images, documents = params.documents))
        pendingPersist.add(SecureConfigStore.StoredSessionMessage(
            role = "user", content = effectivePrompt, timestampMs = System.currentTimeMillis(),
            entryId = "${params.runId}_user", imageCount = params.images.size, dreamEligible = useDreams,
        ))
        val mpExtraHeaders = LinkedHashMap<String, String>()
        val enabledMcpServers = resolveMagpieHeadersAndMcp(resolvedBaseUrl, mpExtraHeaders, params.sessionId)
        val registeredTools = OnDeviceToolCatalog.buildRegisteredToolSpecs(
            configStore = configStore,
            magpieClient = magpieClient,
            dovetClient = dovetClient,
            crossDeviceBridge = crossDeviceBridge,
            enabledMagpieMcpServersOverride = enabledMcpServers,
            permissionPolicy = params.permissionPolicy,
        )
        val contextTools = OnDeviceToolCatalog.buildContextTools(
            registeredTools = registeredTools,
            harnessMode = resolvedMode,
            keepRecentTurns = params.keepRecentTurns,
            sessionMessages = existingSession?.messages.orEmpty(),
            activeAccount = activeAgentHubAccount(),
            permissionPolicy = params.permissionPolicy,
        )
        fun estimateTokens() = OnDeviceAgentHelpers.estimateConversationTokens(systemPrompt, conversation, resolvedProtocol) +
            contextTools.active.sumOf { it.description.length + it.inputSchema.toString().length } / 4
        var lastCheckSize = 0
        val contextWindow = params.contextWindow?.takeIf { it > 0 } ?: OnDeviceAgentHelpers.estimateContextWindow(resolvedModel)
        val thinkingBudget = OnDeviceAgentHelpers.resolveThinkingBudget(resolvedEffort, resolvedProtocol, resolvedModel)

        val fullAssistantReply = StringBuilder()
        var lastTurnText = ""
        var latestUserPrompt = params.prompt
        var completedTurns = 0
        var endedOnToolExecution = false
        var lastCallSig: String? = null
        var consecutiveRepeats = 0
        var boulderNudgeSent = false
        var steerSeq = 0
        var assistantSegmentSeq = 0

        fun emitLoopRunError(turn: Int, code: String, message: String, aborted: Boolean = false) {
            val includeUsage = completedTurns > 0 || usageAcc.hasRecordedUsage
            OnDeviceAgentEventSupport.emitRunError(
                emit = emit, runId = params.runId, sessionId = params.sessionId,
                turn = turn, code = code, message = message,
                usage = if (includeUsage) usageAcc.totalUsage() else null,
                lastTurnUsage = if (includeUsage) usageAcc.lastTurnUsage else null,
                aborted = aborted,
            )
        }

        fun applySteerMessages(turn: Int, msgs: List<PhoneDirectWireClient.AgentMessage.User>) {
            for (message in msgs) {
                latestUserPrompt = message.content
                steerSeq += 1
                conversation.add(message.copy(steerId = null))
                pendingPersist.add(SecureConfigStore.StoredSessionMessage(
                    "user", message.content, System.currentTimeMillis(), entryId = "${params.runId}_s$steerSeq", imageCount = message.images.size, dreamEligible = useDreams,
                ))
            }
            emit("steer_applied", buildJsonObject {
                put("type", "steer_applied"); put("runId", params.runId); put("sessionId", params.sessionId); put("turn", turn)
                put("messages", buildJsonArray { msgs.forEach { add(JsonPrimitive(it.content)) } })
                put("steerIds", buildJsonArray { msgs.mapNotNull { it.steerId }.forEach { add(JsonPrimitive(it)) } })
            })
        }

        fun drainPendingSteer(boundary: SteerBoundary) = runControl?.drainSteer?.invoke(boundary).orEmpty()

        try {
            for (turn in 1..boundedTurns) {
                checkCancelled()
                if (turn > 1) {
                    val pending = drainPendingSteer(if (turn == boundedTurns) SteerBoundary.LAST_TURN else SteerBoundary.NEXT_TURN)
                    if (pending.isNotEmpty()) applySteerMessages(turn, pending)
                }
                completedTurns = turn
                emit("turn_start", buildJsonObject { put("type", "turn_start"); put("runId", params.runId); put("sessionId", params.sessionId); put("turn", turn) })

                if (params.thresholdPct > 0) {
                    val size = usageAcc.calibratedContextTokens(estimateTokens())
                    if (size.toLong() > contextWindow.toLong() * params.thresholdPct / 100L && size > lastCheckSize) {
                        val outcome = checkpoint("threshold", "Earlier context", params.keepRecentTurns)
                        lastCheckSize = if (outcome.compacted) estimateTokens() else size
                    }
                }
                fun invokeTurn(
                    overrideMessages: List<PhoneDirectWireClient.AgentMessage>? = null,
                ): PhoneDirectWireClient.AgentWireOutcome = keyResolver.nextSelection().let { keySel ->
                    wireClient.streamAgentTurn(
                        request = PhoneDirectWireClient.AgentWireRequest(
                            baseUrl = resolvedBaseUrl, apiKey = keySel.apiKey, modelId = resolvedModel,
                            systemPrompt = systemPrompt, messages = overrideMessages ?: sanitizeLiveConversation(), tools = contextTools.active.toList(),
                            protocol = resolvedProtocol, sessionId = params.sessionId, extraHeaders = mpExtraHeaders,
                            maxOutputTokens = effectiveGenerationParams?.maxOutputTokens, modelMaxOutputTokens = params.modelMaxOutputTokens,
                            temperature = effectiveGenerationParams?.temperature, topP = effectiveGenerationParams?.topP,
                            reasoningEffort = resolvedEffort, thinkingBudgetTokens = thinkingBudget,
                            supportsImageInput = params.supportsImageInput, supportsPdfInput = params.supportsPdfInput,
                            isCancelled = isWireCancelled, onAbortableConnection = runControl?.onAbortableConnection,
                            apiKeyPool = keySel.apiKeyPool, onApiKeyFailure = keySel.onApiKeyFailure,
                        ),
                        onThinkingDelta = { delta ->
                            emit("thinking_delta", buildJsonObject { put("type", "thinking_delta"); put("runId", params.runId); put("sessionId", params.sessionId); put("turn", turn); put("delta", delta) })
                        },
                        onTextDelta = { delta ->
                            emit("text_delta", buildJsonObject { put("type", "text_delta"); put("runId", params.runId); put("sessionId", params.sessionId); put("turn", turn); put("delta", delta) })
                        },
                    )
                }

                val turnBaseline = estimateTokens()
                var turnOutcome = invokeTurn()
                usageAcc.record(turnOutcome.usage, turnBaseline)
                checkCancelled()
                if (!turnOutcome.ok && OnDeviceAgentHelpers.isContextOverflowError(turnOutcome.statusCode, turnOutcome.errorMessage)) {
                    val staged = stageCheckpoint("Context limit", 1, overflowRecovery = true)
                    if (OnDeviceCompactionSupport.canCommitStagedCompaction(staged, isWireCancelled)) {
                        turnOutcome = invokeTurn(staged.projected)
                        usageAcc.record(turnOutcome.usage)
                        checkCancelled()
                        if (turnOutcome.ok && !isWireCancelled()) {
                            commitCheckpoint("overflow-recovery", staged)
                            usageAcc.recordThresholdUsage(turnOutcome.usage, estimateTokens())
                        }
                    }
                }

                if (!turnOutcome.ok) {
                    val errText = turnOutcome.errorMessage ?: "Model wire turn failed."
                    flushPersistedMessages()
                    emitLoopRunError(turn, "WIRE_TURN_ERROR", errText)
                    return@withContext AgentRunSummary(false, params.runId, params.sessionId, resolvedModel, completedTurns, fullAssistantReply.toString(), currentTodos, errText, usageAcc.totalUsage())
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
                val canContinueText = normalizedCalls.isEmpty() && turn < boundedTurns
                val boulderRemaining = if (canContinueText && resolvedMode != "pi-sovereign" && !boulderNudgeSent) {
                    OnDeviceAgentHelpers.toStoredTodos(currentTodos).filter { it.status == "pending" || it.status == "in_progress" }
                } else emptyList()
                val pendingSteer = if (canContinueText) {
                    drainPendingSteer(if (boulderRemaining.isEmpty()) SteerBoundary.FINISH_IF_EMPTY else SteerBoundary.NEXT_TURN)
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
                    entryId = assistantEntryId, modelId = resolvedModel, thinking = turnOutcome.thinking,
                    thinkingBlocks = turnOutcome.thinkingBlocks.map(OnDeviceAgentHelpers::toStoredThinkingBlock),
                    reasoningContent = turnOutcome.reasoningContent,
                    toolCalls = normalizedCalls.map {
                        val persistedArgs = if (isMemoryManageToolName(it.name)) {
                            OnDeviceToolPersistenceSupport.buildRedactedMemoryEnvelope(it.arguments).toString()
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
                        OnDeviceAgentEventSupport.emitToolStart(emit, params.runId, params.sessionId, turn, call)
                        OnDeviceAgentEventSupport.emitToolEnd(emit, params.runId, params.sessionId, turn, call, "blocked", false, 0L, rejectMsg)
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
                    OnDeviceAgentEventSupport.emitToolStart(emit, params.runId, params.sessionId, turn, call)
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
                                usageAcc.calibratedContextTokens(estimateTokens()),
                                contextWindow,
                                usageAcc.thresholdUsage,
                                activeAgentHubAccount = pcAccountBefore,
                            ) {
                                configStore.getSession(params.sessionId)?.messages.orEmpty() + pendingPersist
                            }
                        else -> runGuardedToolCall(
                            params, resolvedPermissionPolicy, runControl, sessionEpoch, turn, call,
                            createSessionWithAllowedTool = { toolName -> appendToSession(emptyList(), allowedTools = listOf(toolName)) },
                            expectedPcAccount = pcAccountBefore, activeAgentHubAccount = ::activeAgentHubAccount,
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
                        OnDeviceToolPersistenceSupport.buildRedactedMemoryEnvelope(call.arguments, toolOutputJson, toolOk).toString()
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
                    OnDeviceAgentEventSupport.emitToolEnd(emit, params.runId, params.sessionId, turn, call, toolStatus, toolOk, dur, emittedSseOutput)

                    val (cleanedForModel, screenshotAttachment) = OnDeviceAgentHelpers.extractScreenshotAttachment(
                        toolOutputJson,
                        call.name,
                        allowImages = params.supportsImageInput,
                    )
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
                    val persisted = OnDeviceToolPersistenceSupport.buildPersistedToolOutcome(
                        toolName = call.name,
                        isRemotePcCall = isRemotePcCall,
                        pcAccountChanged = pcAccountChanged,
                        pcAccountBefore = pcAccountBefore,
                        checkpointSanitizedAfter = checkpointSanitizedAfter,
                        sseOutput = sseOutput,
                        toolOk = toolOk,
                        hasScreenshot = screenshotAttachment != null,
                    )
                    pendingPersist.add(SecureConfigStore.StoredSessionMessage(
                        role = "tool", content = persisted.content, timestampMs = System.currentTimeMillis(),
                        entryId = "${call.id}_res", toolCallId = call.id, toolName = call.name,
                        isError = persisted.isError, durationMs = dur, imageCount = persisted.imageCount,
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
                emitLoopRunError(completedTurns, "MAX_TURNS_EXCEEDED", limitMsg)
                return@withContext AgentRunSummary(false, params.runId, params.sessionId, resolvedModel, completedTurns, fullAssistantReply.toString().ifBlank { limitMsg }, currentTodos, limitMsg, usageAcc.totalUsage())
            }

            val finalFlushErr = flushPersistedMessages()
            if (finalFlushErr != null) {
                val errMsg = finalFlushErr.message?.takeIf { it.isNotBlank() } ?: "Failed to persist session messages."
                emitLoopRunError(completedTurns, "SESSION_PERSIST_FAILED", errMsg)
                return@withContext AgentRunSummary(false, params.runId, params.sessionId, resolvedModel, completedTurns, fullAssistantReply.toString(), currentTodos, errMsg, usageAcc.totalUsage())
            }
            if (useDreams) dreams.schedule(resolvedModel)
            val usageObj = usageAcc.totalUsage()
            if (lastTurnText.isNotBlank() && !isWireCancelled()) {
                val user = latestUserPrompt
                val assistant = lastTurnText
                runControl?.schedulePromptSuggestion?.invoke("${params.runId}_assistant") {
                    val keySel = keyResolver.nextSelection()
                    suggestNextPrompt(wireClient, resolvedBaseUrl, keySel.apiKey, resolvedModel, resolvedProtocol,
                        params.sessionId, mpExtraHeaders, user, assistant, keySel.apiKeyPool, keySel.onApiKeyFailure)
                }
            }
            emit("run_done", buildJsonObject {
                put("type", "run_done"); put("ok", true); put("runId", params.runId); put("sessionId", params.sessionId)
                put("modelId", resolvedModel); put("resolvedModel", resolvedModel)
                put("turns", completedTurns); put("turnsExecuted", completedTurns)
                put("text", lastTurnText); put("todos", currentTodos)
                put("usage", OnDeviceAgentEventSupport.usageToJson(usageObj))
                if (completedTurns > 0) {
                    usageAcc.lastTurnUsage?.let { put("lastTurnUsage", OnDeviceAgentEventSupport.usageToJson(it)) }
                }
            })
            AgentRunSummary(true, params.runId, params.sessionId, resolvedModel, completedTurns, fullAssistantReply.toString(), currentTodos, usage = usageObj)
        } catch (e: CancellationException) {
            val msg = e.message?.takeIf { it.isNotBlank() } ?: "Run aborted."
            OnDeviceToolPersistenceSupport.appendAbortedToolResults(pendingPersist, msg)
            flushPersistedMessages(abortOnFenced = false)
            emitLoopRunError(completedTurns, "RUN_ABORTED", msg, aborted = true)
            throw e
        } finally {
            flushPersistedMessages(abortOnFenced = false)
        }
    }

    private suspend fun runGuardedToolCall(
        params: AgentRunParams,
        resolvedPermissionPolicy: String,
        runControl: AgentRunControl?,
        sessionEpoch: Long, turn: Int, call: PhoneDirectWireClient.AgentToolCall,
        createSessionWithAllowedTool: (String) -> SessionAppendResult,
        expectedPcAccount: AgentHubAccountScope?,
        activeAgentHubAccount: () -> AgentHubAccountScope?,
        onTodoUpdated: (JsonArray) -> Unit,
        onShellDelta: (String, String) -> Unit,
        checkCancelled: suspend () -> Unit,
    ): Triple<String, Boolean, String> {
        if (OnDeviceToolCatalog.isPlanMode(params.permissionPolicy) && !OnDeviceToolCatalog.isPlanModeReadonlyToolCall(call.name, call.arguments)) {
            return OnDeviceToolCatalog.buildPlanModeBlockedResult(call.name)
        }
        val approvalReq = if (params.enableApprovals && runControl?.awaitApproval != null) {
            val liveAllowedTools = OnDeviceToolPersistenceSupport.readLiveAllowedTools(configStore, params.sessionId, sessionEpoch)
            OnDeviceAgentHelpers.evaluateToolApproval(call.name, call.arguments, resolvedPermissionPolicy, liveAllowedTools)
        } else null
        if (approvalReq != null) {
            val dec = runControl!!.awaitApproval!!.invoke(turn, call.id, call.name, call.arguments, approvalReq.code, approvalReq.reason, approvalReq.risk)
            checkCancelled()
            if (!dec.approved) {
                val denied = dec.reason?.takeIf { it.isNotBlank() } ?: "用户拒绝执行工具 ${call.name}。"
                return Triple("blocked", false, buildJsonObject { put("ok", false); put("code", "USER_DENIED_APPROVAL"); put("error", "[USER_DENIED_APPROVAL] $denied") }.toString())
            }
            OnDeviceToolPersistenceSupport.checkRemotePcAccountFence(call.name, expectedPcAccount, activeAgentHubAccount())?.let { return it }
            if (dec.allowInSession && approvalReq.code != "HIGH_RISK_SHELL_APPROVAL") {
                runCatching {
                    OnDeviceToolPersistenceSupport.persistAllowedToolGrant(configStore, params.sessionId, call.name, sessionEpoch) {
                        createSessionWithAllowedTool(call.name)
                    }
                }.onFailure { err ->
                    runCatching { Log.w(LOG_TAG, "Failed to persist allowedTools for ${params.sessionId}", err) }
                }
            }
        }
        OnDeviceToolPersistenceSupport.checkRemotePcAccountFence(call.name, expectedPcAccount, activeAgentHubAccount())?.let { return it }
        val currentJob = currentCoroutineContext()[Job]
        val isCancelled = {
            runControl?.isCancelled?.invoke() == true || currentJob?.isCancelled == true || Thread.currentThread().isInterrupted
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

    private fun resolveMagpieHeadersAndMcp(
        resolvedBaseUrl: String,
        targetHeaders: MutableMap<String, String>,
        sessionId: String? = null,
    ): List<String> = OnDeviceAgentEventSupport.resolveMagpieHeadersAndMcp(
        configStore, magpieClient, resolvedBaseUrl, targetHeaders, sessionId,
    )

    companion object {
        private const val LOG_TAG = "OsmatAgentRunner"
        const val DEFAULT_MAX_TURNS = 25
        private const val MAX_ALLOWED_TURNS = 48
        internal const val DEFAULT_REPEAT_CALL_BLOCK_THRESHOLD = 3
        internal const val READ_SESSION_POLL_REPEAT_BLOCK_THRESHOLD = 9

        internal fun resolveRepeatCallBlockThreshold(toolName: String, arguments: JsonObject): Int {
            val action = (arguments["action"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()
            return if (toolName == "pc_control" && action == "read_session") READ_SESSION_POLL_REPEAT_BLOCK_THRESHOLD
            else DEFAULT_REPEAT_CALL_BLOCK_THRESHOLD
        }

        fun buildToolSpecs(enabledMagpieMcpServers: List<String> = emptyList(), dovetEnabled: Boolean = false): List<PhoneDirectWireClient.AgentToolSpec> =
            OnDeviceAgentHelpers.buildToolSpecs(enabledMagpieMcpServers, dovetEnabled)
    }
}
