package dev.tanner.osmat.keepalive

import dev.tanner.osmat.security.PcSessionContextSupport
import dev.tanner.osmat.security.PcSessionContextSupport.AgentHubAccountScope
import dev.tanner.osmat.security.SecureConfigStore

/**
 * Pure staging and commit helpers for on-device context compaction.
 * Builds a [StagedCompaction] projection without mutating live conversation or persistence queues
 * until [commitStagedCompaction] succeeds, keeping [OnDeviceAgentHelpers] and [OnDeviceAgentRunner]
 * well below the 800-line file cap.
 *
 * Author: Tanner
 */
internal object OnDeviceCompactionSupport {

    private const val FOLD_TOOL_RESULT_CHAR_THRESHOLD = 240
    private const val CHECKPOINT_HEADER = "[Context Checkpoint Summary]\n"
    const val PC_SESSION_CHECKPOINT_LINE_PREFIX = "pc_control read_session: "

    data class StagedCompaction(
        val projected: List<PhoneDirectWireClient.AgentMessage>,
        val tokensBefore: Int,
        val tokensAfter: Int,
        val summary: String,
        val keepRecentTurns: Int,
        val foldOnly: Boolean,
        val foldedCount: Int,
        val checkpointContext: SecureConfigStore.StoredContext?,
    ) {
        val canCommit: Boolean
            get() = (!foldOnly || foldedCount > 0) && tokensAfter < tokensBefore

        fun toOutcome(compacted: Boolean): OnDeviceAgentHelpers.CompactionOutcome =
            OnDeviceAgentHelpers.CompactionOutcome(
                compacted = compacted,
                tokensBefore = tokensBefore,
                tokensAfter = if (compacted) tokensAfter else tokensBefore,
                summary = summary,
            )
    }

    fun stageCompaction(
        systemPrompt: String,
        messages: List<PhoneDirectWireClient.AgentMessage>,
        preserveRecentTurns: Int = 2,
        aggressive: Boolean = false,
        focus: String = "",
        replay: Boolean = false,
        protocol: PhoneDirectWireClient.WireProtocol? = null,
        context: SecureConfigStore.StoredContext? = null,
        activeAgentHubAccount: AgentHubAccountScope? = null,
    ): StagedCompaction {
        val tokensBefore = OnDeviceAgentHelpers.estimateConversationTokens(systemPrompt, messages, protocol)
        val previous = (messages.firstOrNull() as? PhoneDirectWireClient.AgentMessage.User)?.checkpointSummary
        val history = if (previous == null) messages else messages.drop(1)
        val users = history.indices.filter { history[it] is PhoneDirectWireClient.AgentMessage.User }
        val assistants = history.indices.filter { history[it] is PhoneDirectWireClient.AgentMessage.Assistant }
        val latest = assistants.lastOrNull()
        val lastBatch = latest?.let { history[it] as PhoneDirectWireClient.AgentMessage.Assistant }
        val protectedStart = assistants.getOrNull(assistants.size - preserveRecentTurns) ?: 0
        val userCut = users.getOrNull(users.size - preserveRecentTurns)
        val requestedCut = when {
            !aggressive -> 0
            userCut != null && userCut > 0 -> userCut
            assistants.size > preserveRecentTurns -> protectedStart
            else -> 0
        }
        // A steer can follow tool results that have not reached the model yet.
        val cut = if (latest != null && latest < requestedCut && !lastBatch?.toolCalls.isNullOrEmpty()) {
            minOf(protectedStart, latest)
        } else {
            requestedCut
        }
        val summary = if (replay) {
            focus.ifBlank { if (cut > 0) "Earlier turns compacted." else "" }
        } else {
            buildString {
                previous?.takeLast(1200)?.let { appendLine(it) }
                history.take(cut).mapNotNull {
                    when (it) {
                        is PhoneDirectWireClient.AgentMessage.User ->
                            if (it.content.take(220) == context?.initialRequest) null else "user: ${it.content.take(180)}"
                        is PhoneDirectWireClient.AgentMessage.Assistant ->
                            it.content.takeIf(String::isNotBlank)?.let { text -> "assistant: ${text.take(180)}" }
                        else -> null
                    }
                }.takeLast(6).forEach { appendLine(it) }
                append(focus)
            }.trim().ifBlank { if (cut > 0) "Earlier turns compacted." else "" }
        }
        val projected = ArrayList<PhoneDirectWireClient.AgentMessage>()
        if (summary.isNotBlank()) {
            val content = buildString {
                append(CHECKPOINT_HEADER)
                context?.initialRequest?.takeIf { it.isNotBlank() }?.let { appendLine("Initial request: $it") }
                PcSessionContextSupport.filterPcSessionsForAccount(context?.pcSessions.orEmpty(), activeAgentHubAccount)
                    .forEach { appendLine("$PC_SESSION_CHECKPOINT_LINE_PREFIX$it") }
                append(summary)
            }
            projected.add(PhoneDirectWireClient.AgentMessage.User(content, checkpointSummary = summary))
        }
        var foldedCount = 0
        for (i in cut until history.size) {
            val msg = history[i]
            if (i < protectedStart && msg is PhoneDirectWireClient.AgentMessage.ToolResult &&
                !msg.isError && (msg.content.length > FOLD_TOOL_RESULT_CHAR_THRESHOLD || msg.images.isNotEmpty())
            ) {
                foldedCount += 1
                projected.add(msg.copy(content = "[Folded ${msg.toolName}, ${msg.content.length} chars]", images = emptyList()))
            } else {
                projected.add(msg)
            }
        }
        val tokensAfter = OnDeviceAgentHelpers.estimateConversationTokens(systemPrompt, projected, protocol)
        return StagedCompaction(
            projected = projected,
            tokensBefore = tokensBefore,
            tokensAfter = tokensAfter,
            summary = summary,
            keepRecentTurns = preserveRecentTurns,
            foldOnly = !aggressive,
            foldedCount = foldedCount,
            checkpointContext = context,
        )
    }

    fun canCommitStagedCompaction(
        staged: StagedCompaction,
        isCancelled: () -> Boolean = { false },
    ): Boolean = !isCancelled() && staged.canCommit

    fun commitStagedCompaction(
        staged: StagedCompaction,
        conversation: MutableList<PhoneDirectWireClient.AgentMessage>,
        pendingPersist: MutableList<SecureConfigStore.StoredSessionMessage>,
        entryId: String,
        systemPrompt: String,
        isCancelled: () -> Boolean = { false },
    ): OnDeviceAgentHelpers.CompactionOutcome? {
        if (!canCommitStagedCompaction(staged, isCancelled)) return null
        conversation.clear()
        conversation.addAll(staged.projected)
        pendingPersist.add(
            SecureConfigStore.StoredSessionMessage(
                role = "compaction",
                content = staged.summary,
                entryId = entryId,
                keepRecentTurns = staged.keepRecentTurns,
                foldOnly = staged.foldOnly,
                checkpointContext = staged.checkpointContext,
                retainedTokens = (staged.tokensAfter - systemPrompt.length / 4).coerceAtLeast(0),
            ),
        )
        return staged.toOutcome(compacted = true)
    }

    fun compactConversation(
        systemPrompt: String,
        messages: MutableList<PhoneDirectWireClient.AgentMessage>,
        preserveRecentTurns: Int = 2,
        aggressive: Boolean = false,
        focus: String = "",
        replay: Boolean = false,
        onlyIfSmaller: Boolean = false,
        protocol: PhoneDirectWireClient.WireProtocol? = null,
        context: SecureConfigStore.StoredContext? = null,
        activeAgentHubAccount: AgentHubAccountScope? = null,
    ): OnDeviceAgentHelpers.CompactionOutcome {
        val staged = stageCompaction(
            systemPrompt = systemPrompt,
            messages = messages,
            preserveRecentTurns = preserveRecentTurns,
            aggressive = aggressive,
            focus = focus,
            replay = replay,
            protocol = protocol,
            context = context,
            activeAgentHubAccount = activeAgentHubAccount,
        )
        if (onlyIfSmaller && !staged.canCommit) return staged.toOutcome(compacted = false)
        messages.clear()
        messages.addAll(staged.projected)
        return staged.toOutcome(compacted = true)
    }
}
