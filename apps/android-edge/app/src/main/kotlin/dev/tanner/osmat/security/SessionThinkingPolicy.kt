package dev.tanner.osmat.security

/**
 * Shared assistant-content and thinking predicates for Android session sanitization,
 * tree projection, search entry resolution, and Markdown export.
 *
 * Author: Tanner
 */
internal object SessionThinkingPolicy {

    /**
     * Returns true only when the assistant message carries visible reply text.
     * Used when stripping dangling trailing tool calls so thinking-only turns are dropped.
     */
    fun hasVisibleAssistantContent(msg: SecureConfigStore.StoredSessionMessage): Boolean =
        msg.content.isNotBlank()

    /**
     * Extracts human-readable plain thinking text for Markdown export and search snippets.
     * Excludes opaque signatures and redacted thinking payloads.
     */
    fun extractPlainThinking(msg: SecureConfigStore.StoredSessionMessage): String =
        msg.thinking.ifBlank {
            msg.reasoningContent.ifBlank {
                msg.thinkingBlocks.mapNotNull { it.thinking.takeIf(String::isNotBlank) }.joinToString("\n")
            }
        }

    /**
     * Returns true when the message carries any plain or structured thinking metadata,
     * including Anthropic `signature` or `redactedData` blocks.
     */
    fun hasStructuredThinking(msg: SecureConfigStore.StoredSessionMessage): Boolean =
        msg.thinking.isNotBlank() ||
            msg.reasoningContent.isNotBlank() ||
            msg.thinkingBlocks.any {
                it.thinking.isNotBlank() || it.signature.isNotBlank() || it.redactedData.isNotBlank() ||
                    it.thoughtSignature.isNotBlank() || it.reasoningDetail != null
            }

    /**
     * Returns true when an assistant message should project an assistant tree entry.
     * Shared by [SessionStoreSupport.projectEntries] and [SessionStoreSupport.resolveSearchEntryId]
     * so tree projection and search entry ID resolution stay strictly aligned.
     */
    fun hasAssistantTreeEntry(msg: SecureConfigStore.StoredSessionMessage): Boolean =
        msg.content.isNotEmpty() ||
            msg.toolCalls.isEmpty() ||
            hasStructuredThinking(msg)
}
