package dev.tanner.osmat.keepalive

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull

@Serializable
data class WorkApproval(
    val id: String,
    val turnId: String = "",
    val generation: String = "",
    val tool: String = "",
    val target: String = "",
    val reason: String = "",
    val risk: String = "",
    val canApprove: Boolean = true,
    val canDecline: Boolean = true,
) {
    companion object {
        private fun JsonObject.text(key: String) = (get(key) as? JsonPrimitive)?.contentOrNull.orEmpty().trim()

        fun local(event: JsonObject?): WorkApproval? {
            val id = event?.text("approvalId")?.takeIf { it.isNotBlank() } ?: return null
            val input = event["input"] as? JsonObject
            val target = listOf("command", "path", "action").firstNotNullOfOrNull { key ->
                input?.text(key)?.takeIf(String::isNotBlank)
            }.orEmpty()
            return WorkApproval(id, tool = event.text("toolName"), target = target,
                reason = event.text("reason"), risk = event.text("risk"))
        }

        fun remote(hello: JsonObject?, session: String, turn: String, generation: String): WorkApproval? {
            if (generation.isBlank() || session.isBlank()) return null
            val pending = hello?.get("pending_approvals") as? JsonArray ?: return null
            val candidates = pending.filterIsInstance<JsonObject>().filter {
                it.text("hub_session_id") == session &&
                    it.text("host_generation") == generation &&
                    it.text("approval_id").isNotEmpty()
            }
            val request = if (turn.isNotBlank()) {
                candidates.firstOrNull { it.text("turn_id") == turn }
            } else {
                candidates.singleOrNull() ?: candidates.takeIf { list ->
                    val sharedTurn = list.firstOrNull()?.text("turn_id").orEmpty()
                    sharedTurn.isNotBlank() && list.all { it.text("turn_id") == sharedTurn }
                }?.first()
            } ?: return null
            val resolvedTurn = turn.ifBlank { request.text("turn_id") }
            return WorkApproval(
                request.text("approval_id"), resolvedTurn, generation, request.text("tool_name"),
                request.text("command_preview").ifBlank { request.text("path") }, request.text("description"),
                request.text("risk_level"), (request["can_approve"] as? JsonPrimitive)?.booleanOrNull != false,
                (request["can_decline"] as? JsonPrimitive)?.booleanOrNull != false,
            )
        }
    }
}
