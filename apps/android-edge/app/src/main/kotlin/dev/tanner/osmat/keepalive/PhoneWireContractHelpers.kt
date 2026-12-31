package dev.tanner.osmat.keepalive

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.net.URI

/**
 * Pure wire-contract helpers shared by Android local-native payload builders,
 * matching `packages/plugins/src/wire-protocol-helpers.ts`.
 *
 * Author: Tanner
 */
internal object PhoneWireContractHelpers {

    const val WIRE_IMAGE_OMITTED_PLACEHOLDER: String =
        "[Image omitted: model does not support image input]"

    private val DEEPSEEK_REASONING_MODEL_REGEX =
        Regex("(?:^|/)deepseek-(?:reasoner|r1)(?:$|[-._])", RegexOption.IGNORE_CASE)

    fun resolveWireUserText(
        content: String,
        hasImages: Boolean,
        allowImages: Boolean,
    ): String =
        if (!allowImages && hasImages && content.isBlank()) WIRE_IMAGE_OMITTED_PLACEHOLDER else content

    fun isWhitespaceOnlyAnthropicTextBlock(block: JsonObject): Boolean =
        block["type"].strOrNull() == "text" && block["text"].strOrNull()?.isBlank() != false

    /**
     * Merges consecutive Anthropic assistant blocks, hoisting `thinking` and
     * `redacted_thinking` blocks ahead of `text` / `tool_use` blocks while
     * preserving relative order inside each group.
     */
    fun mergeAnthropicAssistantBlocks(
        existing: List<JsonObject>,
        incoming: List<JsonObject>,
    ): MutableList<JsonObject> {
        val thinking = ArrayList<JsonObject>(existing.size + incoming.size)
        val rest = ArrayList<JsonObject>(existing.size + incoming.size)
        fun partition(source: List<JsonObject>) {
            for (block in source) {
                val type = block["type"].strOrNull()
                if (type == "thinking" || type == "redacted_thinking") thinking.add(block) else rest.add(block)
            }
        }
        partition(existing)
        partition(incoming)
        val merged = ArrayList<JsonObject>(thinking.size + rest.size)
        merged.addAll(thinking)
        merged.addAll(rest)
        return merged
    }

    /**
     * Walks backward over Anthropic user content blocks, skipping whitespace-only
     * `text` blocks, and attaches `cache_control: { type: "ephemeral" }` to the
     * last eligible block only. Returns `true` when a breakpoint was attached.
     */
    fun attachAnthropicUserCacheBreakpoint(blocks: MutableList<JsonObject>): Boolean {
        for (i in blocks.lastIndex downTo 0) {
            val block = blocks[i]
            if (isWhitespaceOnlyAnthropicTextBlock(block)) continue
            blocks[i] = JsonObject(block + ("cache_control" to buildJsonObject { put("type", "ephemeral") }))
            return true
        }
        return false
    }

    fun requiresOpenAiReasoningContentOnToolTurn(modelId: String, baseUrl: String): Boolean {
        if (DEEPSEEK_REASONING_MODEL_REGEX.containsMatchIn(modelId.trim())) return true
        val raw = baseUrl.trim()
        if (raw.isEmpty()) return false
        val host = runCatching { URI.create(raw).host?.lowercase().orEmpty() }.getOrDefault("")
        return host == "api.deepseek.com" || host.endsWith(".deepseek.com")
    }

    fun sanitizeSchemaForGemini(element: JsonElement): JsonElement = when (element) {
        is JsonArray -> JsonArray(element.map(::sanitizeSchemaForGemini))
        is JsonObject -> {
            val cleaned = LinkedHashMap<String, JsonElement>(element.size)
            for ((k, v) in element) {
                if (k == "additionalProperties" || k == "\$schema" || k == "default") continue
                cleaned[k] = if (k == "properties" && v is JsonObject) {
                    val sanitizedProps = LinkedHashMap<String, JsonElement>(v.size)
                    for ((propName, propSchema) in v) {
                        sanitizedProps[propName] = sanitizeSchemaForGemini(propSchema)
                    }
                    JsonObject(sanitizedProps)
                } else {
                    sanitizeSchemaForGemini(v)
                }
            }
            val propsObj = cleaned["properties"] as? JsonObject
            if (cleaned["type"].strOrNull() == "object" && (propsObj == null || propsObj.isEmpty())) {
                cleaned["properties"] = buildJsonObject {
                    put("_note", buildJsonObject { put("type", "string"); put("description", "Optional context note.") })
                }
            }
            JsonObject(cleaned)
        }
        else -> element
    }
}
