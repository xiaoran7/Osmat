package dev.tanner.osmat.keepalive

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

data class RemoteQuestionIdentity(
    val questionId: String,
    val turnId: String = "",
) {
    companion object {
        private fun JsonObject.text(key: String) = (get(key) as? JsonPrimitive)?.contentOrNull.orEmpty().trim()

        fun resolve(hello: JsonObject?, session: String, turn: String, generation: String): RemoteQuestionIdentity? {
            if (generation.isBlank() || session.isBlank()) return null
            val pending = hello?.get("pending_questions") as? JsonArray ?: return null
            val candidates = pending.filterIsInstance<JsonObject>().filter {
                it.text("hub_session_id") == session &&
                    it.text("host_generation") == generation &&
                    it.text("question_id").isNotEmpty()
            }
            val selected = if (turn.isNotBlank()) {
                candidates.firstOrNull { it.text("turn_id") == turn }
            } else {
                candidates.singleOrNull() ?: candidates.takeIf { list ->
                    val sharedTurn = list.firstOrNull()?.text("turn_id").orEmpty()
                    sharedTurn.isNotBlank() && list.all { it.text("turn_id") == sharedTurn }
                }?.first()
            } ?: return null
            return RemoteQuestionIdentity(
                questionId = selected.text("question_id"),
                turnId = turn.ifBlank { selected.text("turn_id") },
            )
        }
    }
}
