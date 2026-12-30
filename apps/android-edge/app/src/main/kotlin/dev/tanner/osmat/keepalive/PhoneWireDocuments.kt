package dev.tanner.osmat.keepalive

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.nio.charset.StandardCharsets
import java.util.Base64

/**
 * Modular PDF document attachment sanitization, native wire block builders, and
 * extracted-text fallback helpers mirroring `packages/plugins/src/wire-documents.ts`
 * and `apps/server/src/product-run-stream.ts`.
 *
 * Author: Tanner
 */
data class WireDocumentAttachment(
    val mediaType: String = "application/pdf",
    val dataBase64: String,
    val name: String? = null,
    val extractedText: String? = null,
)

internal object PhoneWireDocuments {

    const val MAX_DOCUMENT_FILE_BYTES: Int = 10 * 1024 * 1024
    const val MAX_DOCUMENT_TOTAL_BYTES: Int = 20 * 1024 * 1024
    const val MAX_EXTRACTED_DOCUMENT_CHARS: Int = 48_000
    const val MAX_DOCUMENT_NAME_CHARS: Int = 160
    const val DEFAULT_DOCUMENT_PROMPT: String = "请分析附带的文档。"
    const val DEFAULT_IMAGE_PROMPT: String = "请分析附带的图片。"
    const val WIRE_DOCUMENT_OMITTED_PLACEHOLDER: String =
        "[Document omitted: model or endpoint does not support native PDF input and no extracted text is available]"

    private val VALID_DOCUMENT_MIMES = setOf("application/pdf")
    private val STRICT_DOC_BASE64_RE = Regex("^[A-Za-z0-9+/]*={0,2}$")
    private val WHITESPACE_RE = Regex("\\s+")

    sealed interface ParseResult {
        data class Ok(val documents: List<WireDocumentAttachment>) : ParseResult
        data object Invalid : ParseResult
    }

    fun invalidDocumentsErrorJson(): String =
        """{"ok":false,"error":"invalid_documents","message":"Invalid or oversized PDF document attachment."}"""

    fun parseOrRespond(
        body: JsonObject,
        respond: (Int, String) -> Unit,
    ): List<WireDocumentAttachment>? = when (val res = parseIncomingDocuments(body)) {
        is ParseResult.Ok -> res.documents
        ParseResult.Invalid -> {
            respond(400, invalidDocumentsErrorJson())
            null
        }
    }

    fun resolveDefaultPrompt(rawPrompt: String, hasImages: Boolean, hasDocuments: Boolean): String {
        val trimmed = rawPrompt.trim()
        if (trimmed.isNotEmpty()) return trimmed
        if (hasDocuments && !hasImages) return DEFAULT_DOCUMENT_PROMPT
        if (hasImages) return DEFAULT_IMAGE_PROMPT
        return ""
    }

    fun parseIncomingDocuments(body: JsonObject): ParseResult {
        if ("documents" !in body) return ParseResult.Ok(emptyList())
        val raw = body["documents"]
        if (raw == null || raw is JsonNull) return ParseResult.Ok(emptyList())
        val arr = raw as? JsonArray ?: return ParseResult.Invalid
        if (arr.isEmpty()) return ParseResult.Ok(emptyList())
        val sanitized = sanitizeIncomingDocuments(arr) ?: return ParseResult.Invalid
        return if (sanitized.size == arr.size) ParseResult.Ok(sanitized) else ParseResult.Invalid
    }

    fun sanitizeIncomingDocuments(rawArray: JsonArray?): List<WireDocumentAttachment>? {
        if (rawArray == null || rawArray.isEmpty()) return emptyList()
        val out = ArrayList<WireDocumentAttachment>(rawArray.size)
        var totalBytes = 0
        for (item in rawArray) {
            val obj = item.objOrNull() ?: return null
            val mediaType = obj["mediaType"].strOrNull()?.trim()?.lowercase().orEmpty()
            val dataBase64 = obj["dataBase64"].strOrNull()?.replace(WHITESPACE_RE, "").orEmpty()
            if (mediaType !in VALID_DOCUMENT_MIMES || dataBase64.isEmpty()) return null
            if (dataBase64.length % 4 != 0 || !STRICT_DOC_BASE64_RE.matches(dataBase64)) return null
            val padding = when {
                dataBase64.endsWith("==") -> 2
                dataBase64.endsWith("=") -> 1
                else -> 0
            }
            val estimatedBytes = (dataBase64.length / 4) * 3 - padding
            if (estimatedBytes <= 0 || estimatedBytes > MAX_DOCUMENT_FILE_BYTES) return null
            totalBytes += estimatedBytes
            if (totalBytes > MAX_DOCUMENT_TOTAL_BYTES) return null
            val headSliceLen = minOf(dataBase64.length, 1400) - (minOf(dataBase64.length, 1400) % 4)
            if (headSliceLen <= 0) return null
            val headBytes = runCatching {
                Base64.getDecoder().decode(dataBase64.substring(0, headSliceLen))
            }.getOrNull() ?: return null
            val headText = String(headBytes, StandardCharsets.ISO_8859_1)
            if (!headText.contains("%PDF-")) return null
            val name = obj["name"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }?.take(MAX_DOCUMENT_NAME_CHARS)
            val extractedText = obj["extractedText"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                ?.take(MAX_EXTRACTED_DOCUMENT_CHARS)
            out.add(
                WireDocumentAttachment(
                    mediaType = "application/pdf",
                    dataBase64 = dataBase64,
                    name = name,
                    extractedText = extractedText,
                ),
            )
        }
        return out
    }

    fun protocolSupportsNativePdf(protocol: PhoneDirectWireClient.WireProtocol): Boolean =
        protocol == PhoneDirectWireClient.WireProtocol.MESSAGES ||
            protocol == PhoneDirectWireClient.WireProtocol.RESPONSES ||
            protocol == PhoneDirectWireClient.WireProtocol.GEMINI

    fun toAnthropicDocumentBlocks(documents: List<WireDocumentAttachment>): List<JsonObject> {
        if (documents.isEmpty()) return emptyList()
        return documents.map { doc ->
            buildJsonObject {
                put("type", "document")
                put(
                    "source",
                    buildJsonObject {
                        put("type", "base64")
                        put("media_type", doc.mediaType)
                        put("data", doc.dataBase64)
                    },
                )
                doc.name?.takeIf { it.isNotEmpty() }?.let { put("title", it) }
            }
        }
    }

    fun toOpenAiResponsesDocumentBlocks(documents: List<WireDocumentAttachment>): List<JsonObject> {
        if (documents.isEmpty()) return emptyList()
        return documents.map { doc ->
            buildJsonObject {
                put("type", "input_file")
                put("filename", doc.name?.takeIf { it.isNotEmpty() } ?: "document.pdf")
                put("file_data", "data:${doc.mediaType};base64,${doc.dataBase64}")
            }
        }
    }

    fun toGeminiDocumentParts(documents: List<WireDocumentAttachment>): List<JsonObject> {
        if (documents.isEmpty()) return emptyList()
        return documents.map { doc ->
            buildJsonObject {
                put(
                    "inlineData",
                    buildJsonObject {
                        put("mimeType", doc.mediaType)
                        put("data", doc.dataBase64)
                    },
                )
            }
        }
    }

    fun formatDocumentFallbackText(documents: List<WireDocumentAttachment>): String =
        documents.joinToString("\n\n") { doc ->
            val label = doc.name?.trim()?.takeIf { it.isNotEmpty() } ?: "document.pdf"
            val extracted = doc.extractedText?.trim()?.takeIf { it.isNotEmpty() }
            if (extracted != null) {
                "[Document: $label]\n$extracted"
            } else {
                "[Document omitted: $label — model or endpoint does not support native PDF input and no extracted text is available]"
            }
        }

    fun resolveWireUserTextWithDocuments(
        content: String,
        documents: List<WireDocumentAttachment>,
        allowNativePdf: Boolean,
    ): String {
        if (allowNativePdf || documents.isEmpty()) return content
        val fallback = formatDocumentFallbackText(documents)
        return if (content.trim().isNotEmpty()) "$content\n\n$fallback" else fallback
    }
}
