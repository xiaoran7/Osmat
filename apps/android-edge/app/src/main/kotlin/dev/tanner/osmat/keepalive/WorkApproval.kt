package dev.tanner.osmat.keepalive

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import java.util.UUID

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
    fun command(sessionId: String, approved: Boolean) = buildJsonObject {
        put("client_cmd_id", UUID.randomUUID().toString())
        put("hub_session_id", sessionId)
        put("host_generation", generation)
        putJsonObject("command") {
            put("action", "resolve_approval")
            put("approval_id", id)
            put("approved", approved)
        }
    }.toString()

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
            if (turn.isBlank() || generation.isBlank() || session.isBlank()) return null
            val pending = hello?.get("pending_approvals") as? JsonArray ?: return null
            val request = pending.filterIsInstance<JsonObject>().firstOrNull {
                it.text("hub_session_id") == session && it.text("turn_id") == turn &&
                    it.text("host_generation") == generation && it.text("approval_id").isNotEmpty()
            } ?: return null
            return WorkApproval(
                request.text("approval_id"), turn, generation, request.text("tool_name"),
                request.text("command_preview").ifBlank { request.text("path") }, request.text("description"),
                request.text("risk_level"), (request["can_approve"] as? JsonPrimitive)?.booleanOrNull != false,
                (request["can_decline"] as? JsonPrimitive)?.booleanOrNull != false,
            )
        }

        fun accepted(body: String, id: String): Boolean {
            val response = runCatching { Json.parseToJsonElement(body) as? JsonObject }.getOrNull() ?: return false
            val receipt = response["receipt"] as? JsonObject ?: return false
            val result = receipt["result"] as? JsonObject ?: return false
            return receipt.text("status") == "accepted" && result.text("approval_id") == id &&
                (result["response_sent"] as? JsonPrimitive)?.booleanOrNull == true
        }
    }
}
