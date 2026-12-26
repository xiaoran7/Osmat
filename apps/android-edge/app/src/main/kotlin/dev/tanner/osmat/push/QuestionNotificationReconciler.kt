package dev.tanner.osmat.push

import android.content.Context
import android.os.Looper
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.MobileNodeRelayWorker
import dev.tanner.osmat.keepalive.RemoteWorkMonitor
import dev.tanner.osmat.keepalive.matchesAgentHubSessionKey
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull

/**
 * Discovers active scoped question notifications for `cancel_question` pushes
 * (including real upstream sessionless `{type: "cancel_question", question_id}`
 * payloads after app restart) and reconciles ambiguous multi-session matches
 * against the AgentHub gateway snapshot.
 *
 * Author: Tanner
 */
internal object QuestionNotificationReconciler {

    internal data class CancelResolution(
        val cancelIds: List<Int> = emptyList(),
        val matchedSessionKey: String? = null,
        val matchedTurnId: String? = null,
        val ambiguousEntries: List<AgentHubFcmPayloadHandler.ActiveNotificationEntry> = emptyList(),
    )

    internal fun resolveCancelTargets(
        questionId: String,
        sessionKey: String?,
        turnId: String,
        activeEntries: Iterable<AgentHubFcmPayloadHandler.ActiveNotificationEntry>,
    ): CancelResolution {
        val cleanId = questionId.trim()
        if (cleanId.isEmpty()) return CancelResolution()
        val cleanSession = sessionKey?.trim().orEmpty()
        val cleanTurn = turnId.trim()
        val matched = activeEntries.filter { entry ->
            if (!entry.isIntervention) return@filter false
            if (entry.questionId?.trim() != cleanId) return@filter false
            val entryTurn = entry.turnId?.trim().orEmpty()
            if (cleanTurn.isNotEmpty() && entryTurn.isNotEmpty() && entryTurn != cleanTurn) return@filter false
            if (cleanSession.isNotEmpty()) {
                matchesAgentHubSessionKey(entry.sessionId, cleanSession)
            } else {
                true
            }
        }
        if (matched.isEmpty()) return CancelResolution()
        val resolvedTurn = resolveUniqueTurnId(cleanTurn, matched)
        if (cleanSession.isNotEmpty()) {
            if (resolvedTurn == null) {
                return CancelResolution(ambiguousEntries = matched)
            }
            return CancelResolution(
                cancelIds = matched.map { it.id }.distinct(),
                matchedSessionKey = cleanSession,
                matchedTurnId = resolvedTurn,
            )
        }
        if (isSingleSessionScope(matched) && resolvedTurn != null) {
            val resolvedSession = matched.mapNotNull { it.sessionId?.trim()?.takeIf(String::isNotEmpty) }.firstOrNull()
            return CancelResolution(
                cancelIds = matched.map { it.id }.distinct(),
                matchedSessionKey = resolvedSession,
                matchedTurnId = resolvedTurn,
            )
        }
        return CancelResolution(ambiguousEntries = matched)
    }

    private fun resolveUniqueTurnId(
        requestedTurnId: String,
        entries: List<AgentHubFcmPayloadHandler.ActiveNotificationEntry>,
    ): String? {
        if (requestedTurnId.isNotEmpty()) return requestedTurnId
        val turns = entries.map { it.turnId?.trim().orEmpty() }
        if (turns.any { it.isEmpty() }) return null
        return turns.distinct().singleOrNull()
    }

    internal fun isSingleSessionScope(entries: List<AgentHubFcmPayloadHandler.ActiveNotificationEntry>): Boolean {
        if (entries.size <= 1) return true
        if (entries.map { it.id }.distinct().size == 1) return true
        val sessions = entries.map { it.sessionId?.trim().orEmpty() }
        if (sessions.any { it.isEmpty() }) return false
        for (i in sessions.indices) {
            for (j in i + 1 until sessions.size) {
                if (!matchesAgentHubSessionKey(sessions[i], sessions[j])) return false
            }
        }
        return true
    }

    internal fun resolveCanceledEntriesFromSnapshot(
        questionId: String,
        entries: List<AgentHubFcmPayloadHandler.ActiveNotificationEntry>,
        sessionsPayload: String?,
        fetchHello: (String) -> String? = { null },
    ): List<AgentHubFcmPayloadHandler.ActiveNotificationEntry> {
        val cleanId = questionId.trim()
        if (cleanId.isEmpty() || entries.isEmpty()) return emptyList()
        val snapshot = parseObject(sessionsPayload)?.takeIf { it.flag("ok") != false } ?: return emptyList()
        val sessions = snapshot["sessions"] as? JsonArray ?: return emptyList()
        val complete = snapshot.flag("has_more") != true
        val runners = (snapshot["runners"] as? JsonArray).orEmpty()
            .filterIsInstance<JsonObject>()
            .associateBy { it.text("runner_id").ifBlank { it.text("id") } }
        val sessionMap = linkedMapOf<String, Pair<JsonObject, JsonObject>>()
        for (item in sessions) {
            val session = item as? JsonObject ?: continue
            val binding = session["binding"] as? JsonObject ?: session
            val runnerId = session.text("runner_id")
            val hubSessionId = binding.text("hub_session_id")
            if (runnerId.isNotEmpty() && hubSessionId.isNotEmpty()) {
                sessionMap["ah:$runnerId::$hubSessionId"] = session to binding
            }
        }
        val fetchedHellos = mutableMapOf<String, JsonObject?>()
        return entries.filter { entry ->
            val parsed = parseAgentHubSessionKey(entry.sessionId) ?: return@filter false
            val (runnerId, hubSessionId) = parsed
            val pair = sessionMap["ah:$runnerId::$hubSessionId"]
            if (pair == null) return@filter complete
            val (session, binding) = pair
            val runner = runners[runnerId]
            if (session.flag("online") == false || runner?.flag("online") == false) return@filter false
            val state = executionState(binding.text("execution_state").ifBlank { session.text("execution_state") })
            if (state == "unknown") return@filter false
            if (state != "waiting_input") return@filter true
            val entryTurn = entry.turnId?.trim().orEmpty()
            val currentTurn = binding.text("current_turn_id")
            if (entryTurn.isNotEmpty() && currentTurn.isNotEmpty() && entryTurn != currentTurn) return@filter true
            val hello = (runner?.get("hello") as? JsonObject)?.takeIf { it["pending_questions"] is JsonArray }
                ?: fetchedHellos.getOrPut(runnerId) {
                    parseObject(fetchHello(runnerId))?.get("hello") as? JsonObject
                }
            val pending = hello?.get("pending_questions") as? JsonArray ?: return@filter false
            val generation = binding.text("host_generation").ifBlank { hello.text("host_generation") }
            val stillPending = pending.filterIsInstance<JsonObject>().any { item ->
                if (item.text("hub_session_id") != hubSessionId) return@any false
                if (item.text("question_id") != cleanId) return@any false
                val itemGen = item.text("host_generation")
                if (generation.isNotEmpty() && itemGen.isNotEmpty() && itemGen != generation) return@any false
                val itemTurn = item.text("turn_id")
                entryTurn.isEmpty() || itemTurn.isEmpty() || itemTurn == entryTurn
            }
            !stillPending
        }
    }

    internal fun reconcileAsync(
        context: Context,
        questionId: String,
        entries: List<AgentHubFcmPayloadHandler.ActiveNotificationEntry>,
        cancelNotification: (Context, Int) -> Boolean,
    ) {
        if (entries.isEmpty()) return
        val appCtx = context.applicationContext ?: context
        val work = Runnable {
            runCatching {
                val store = SecureConfigStore.getInstance(appCtx)
                val gateway = AgentHubGatewayClient(store)
                val timeoutMs = RemoteWorkMonitor.STATUS_CHECK_MS.toInt()
                val sessionsResp = gateway.proxyJson("GET", "/v3/remote/sessions", null, timeoutMs)
                if (!sessionsResp.ok) return@runCatching
                val resolved = resolveCanceledEntriesFromSnapshot(
                    questionId = questionId,
                    entries = entries,
                    sessionsPayload = sessionsResp.bodyJson,
                ) { runnerId ->
                    val path = "/v3/remote/runners/${MobileNodeRelayWorker.encodeSegment(runnerId)}/hello"
                    gateway.proxyJson("GET", path, null, timeoutMs).takeIf { it.ok }?.bodyJson
                }
                for (entry in resolved) {
                    val entryTurn = entry.turnId?.trim().orEmpty()
                    if (entryTurn.isNotEmpty()) {
                        AgentHubFcmPayloadHandler.recordCancelTombstone(
                            kind = "question",
                            targetId = questionId,
                            sessionKey = entry.sessionId,
                            turnId = entryTurn,
                        )
                    }
                    AgentHubFcmPayloadHandler.untrackActiveInterventionNotification(entry.id)
                    AgentHubFcmPayloadHandler.untrackActiveAgentHubNotification(entry.id)
                    cancelNotification(appCtx, entry.id)
                }
            }
        }
        val onMainThread = runCatching {
            val mainLooper = Looper.getMainLooper()
            mainLooper != null && Looper.myLooper() == mainLooper
        }.getOrDefault(false)
        if (onMainThread) {
            Thread(work, "osmat-fcm-q-reconcile").apply { isDaemon = true }.start()
        } else {
            work.run()
        }
    }

    private fun parseAgentHubSessionKey(sessionKey: String?): Pair<String, String>? {
        val clean = sessionKey?.trim().orEmpty()
        if (!clean.startsWith("ah:")) return null
        val rest = clean.removePrefix("ah:")
        val sep = rest.indexOf("::")
        if (sep <= 0) return null
        val runnerId = rest.substring(0, sep).trim()
        val hubSessionId = rest.substring(sep + 2).trim()
        if (runnerId.isEmpty() || hubSessionId.isEmpty()) return null
        return runnerId to hubSessionId
    }

    private fun parseObject(payload: String?): JsonObject? =
        payload?.let { runCatching { Json.parseToJsonElement(it) as? JsonObject }.getOrNull() }

    private fun JsonObject.text(name: String): String =
        (get(name) as? JsonPrimitive)?.contentOrNull.orEmpty().trim()

    private fun JsonObject.flag(name: String): Boolean? =
        (get(name) as? JsonPrimitive)?.booleanOrNull

    private fun executionState(raw: String): String = when (val state = raw.lowercase()) {
        "running", "active", "streaming", "executing", "thinking", "working", "busy", "in_progress" -> "running"
        "awaiting_permission", "waiting_approval" -> "waiting"
        "awaiting_input", "waiting_input" -> "waiting_input"
        "" -> "unknown"
        else -> state
    }
}
