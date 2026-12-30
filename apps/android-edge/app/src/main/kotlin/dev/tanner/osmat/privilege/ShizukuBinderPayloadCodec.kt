package dev.tanner.osmat.privilege

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.util.zip.GZIPInputStream

/**
 * Pure payload decoders for `:shizuku_shell` exec JSON and gzip-compressed UI XML dumps.
 *
 * Author: Tanner
 */
internal object ShizukuBinderPayloadCodec {
    private const val MAX_DECOMPRESSED_XML_BYTES = 4 * 1024 * 1024
    private const val GZIP_MAGIC_0 = 0x1F.toByte()
    private const val GZIP_MAGIC_1 = 0x8B.toByte()

    fun parseExecJson(json: Json, raw: String?): ShizukuBinderManager.ShizukuExecResult {
        if (raw.isNullOrBlank()) {
            return ShizukuBinderManager.ShizukuExecResult(
                -1,
                stderr = "Empty UserService response",
                binderError = "EMPTY_RESPONSE",
            )
        }
        return runCatching {
            val obj: JsonObject = json.parseToJsonElement(raw).jsonObject
            ShizukuBinderManager.ShizukuExecResult(
                exitCode = obj["exitCode"]?.jsonPrimitive?.intOrNull ?: -1,
                stdout = obj["stdout"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                stderr = obj["stderr"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                timedOut = obj["timedOut"]?.jsonPrimitive?.booleanOrNull == true,
                stdoutTruncated = obj["stdoutTruncated"]?.jsonPrimitive?.booleanOrNull == true,
            )
        }.getOrElse {
            ShizukuBinderManager.ShizukuExecResult(0, stdout = raw)
        }
    }

    fun gunzipUiXml(payload: ByteArray): ShizukuBinderManager.ShizukuXmlDumpResult {
        if (payload.isEmpty()) return ShizukuBinderManager.ShizukuXmlDumpResult(error = "EMPTY_UI_DUMP")
        if (payload.size >= 2 && payload[0] == GZIP_MAGIC_0 && payload[1] == GZIP_MAGIC_1) {
            return runCatching {
                val out = ByteArrayOutputStream(32 * 1024)
                val buf = ByteArray(8192)
                var total = 0
                GZIPInputStream(ByteArrayInputStream(payload)).use { gz ->
                    while (true) {
                        val read = gz.read(buf)
                        if (read < 0) break
                        total += read
                        if (total > MAX_DECOMPRESSED_XML_BYTES) {
                            return@runCatching ShizukuBinderManager.ShizukuXmlDumpResult(error = "XML_DECOMPRESS_LIMIT")
                        }
                        out.write(buf, 0, read)
                    }
                }
                ShizukuBinderManager.ShizukuXmlDumpResult(xml = out.toByteArray().toString(Charsets.UTF_8))
            }.getOrElse { ShizukuBinderManager.ShizukuXmlDumpResult(error = "GZIP_DECODE_FAILED") }
        }
        val text = payload.toString(Charsets.UTF_8)
        return ShizukuBinderManager.ShizukuXmlDumpResult(error = text.removePrefix("ERR:").ifBlank { "INVALID_UI_DUMP" })
    }
}
