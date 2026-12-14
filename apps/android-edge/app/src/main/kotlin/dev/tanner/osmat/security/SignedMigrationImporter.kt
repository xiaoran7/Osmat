package dev.tanner.osmat.security

import dev.tanner.osmat.keepalive.arrOrNull
import dev.tanner.osmat.keepalive.boolOrNull
import dev.tanner.osmat.keepalive.objOrNull
import dev.tanner.osmat.keepalive.strOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.File
import java.io.FileOutputStream
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.security.PublicKey
import java.security.Signature
import java.util.Base64
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * Verifies offline `hermes-mobile` (`dev.tanner.hermesmobile`) signed migration bundles,
 * atomically commits `alarm-schedule.json.tmp -> alarm-schedule.json` BEFORE invoking alarm
 * scheduling, and enforces immutable `local_only = true` privacy stamps on historical notifications.
 *
 * Author: Tanner
 */
class SignedMigrationImporter {

    data class ImportedNotificationEntry(
        val id: String,
        val packageName: String,
        val summary: String,
        val localOnly: Boolean,
    )

    data class MigrationResult(
        val verified: Boolean,
        val alarmScheduleFile: File,
        val alarmsPersistedBeforeSchedule: Boolean,
        val scheduledAlarmCount: Int,
        val notifications: List<ImportedNotificationEntry>,
    )

    fun verifyHmacSha256(payloadBytes: ByteArray, signatureBase64: String, hmacSecret: ByteArray): Boolean =
        Companion.verifyHmacSha256(payloadBytes, signatureBase64, hmacSecret)

    fun verifyEcdsaP256(payloadBytes: ByteArray, signatureBase64: String, publicKey: PublicKey): Boolean =
        Companion.verifyEcdsaP256(payloadBytes, signatureBase64, publicKey)

    fun importSignedHmacBundle(
        payloadJson: String,
        signatureBase64: String,
        hmacSecret: ByteArray,
        targetDir: File,
        onScheduleAlarms: (File) -> Unit = {},
    ): MigrationResult = Companion.importSignedHmacBundle(
        payloadJson = payloadJson,
        signatureBase64 = signatureBase64,
        hmacSecret = hmacSecret,
        targetDir = targetDir,
        onScheduleAlarms = onScheduleAlarms,
    )

    fun importSignedEcdsaBundle(
        payloadJson: String,
        signatureBase64: String,
        publicKey: PublicKey,
        targetDir: File,
        onScheduleAlarms: (File) -> Unit = {},
    ): MigrationResult = Companion.importSignedEcdsaBundle(
        payloadJson = payloadJson,
        signatureBase64 = signatureBase64,
        publicKey = publicKey,
        targetDir = targetDir,
        onScheduleAlarms = onScheduleAlarms,
    )

    companion object {
        const val ALARM_SCHEDULE_FILE = "alarm-schedule.json"
        const val ALARM_SCHEDULE_TMP_FILE = "alarm-schedule.json.tmp"
        const val NOTIFICATIONS_ARCHIVE_FILE = "notifications-history.json"
        private val json = Json { ignoreUnknownKeys = true }

        @JvmStatic
        fun signHmacSha256(payloadBytes: ByteArray, hmacSecret: ByteArray): String {
            val mac = Mac.getInstance("HmacSHA256")
            mac.init(SecretKeySpec(hmacSecret, "HmacSHA256"))
            val tag = mac.doFinal(payloadBytes)
            return Base64.getUrlEncoder().withoutPadding().encodeToString(tag)
        }

        fun verifyHmacSha256(
            payloadBytes: ByteArray,
            signatureBase64: String,
            hmacSecret: ByteArray,
        ): Boolean {
            if (hmacSecret.isEmpty() || signatureBase64.isBlank()) return false
            val candidate = runCatching { decodeFlexibleBase64(signatureBase64) }.getOrNull() ?: return false
            val mac = Mac.getInstance("HmacSHA256")
            mac.init(SecretKeySpec(hmacSecret, "HmacSHA256"))
            val expected = mac.doFinal(payloadBytes)
            return MessageDigest.isEqual(expected, candidate)
        }

        fun verifyEcdsaP256(
            payloadBytes: ByteArray,
            signatureBase64: String,
            publicKey: PublicKey,
        ): Boolean {
            if (signatureBase64.isBlank()) return false
            val sigBytes = runCatching { decodeFlexibleBase64(signatureBase64) }.getOrNull() ?: return false
            return runCatching {
                val verifier = Signature.getInstance("SHA256withECDSA")
                verifier.initVerify(publicKey)
                verifier.update(payloadBytes)
                verifier.verify(sigBytes)
            }.getOrDefault(false)
        }

        fun importSignedHmacBundle(
            payloadJson: String,
            signatureBase64: String,
            hmacSecret: ByteArray,
            targetDir: File,
            onScheduleAlarms: (File) -> Unit = {},
        ): MigrationResult {
            val bytes = payloadJson.toByteArray(StandardCharsets.UTF_8)
            if (!verifyHmacSha256(bytes, signatureBase64, hmacSecret)) {
                throw SecurityException("Migration bundle HMAC-SHA256 verification failed")
            }
            return commitVerifiedBundle(payloadJson, targetDir, onScheduleAlarms)
        }

        fun importSignedEcdsaBundle(
            payloadJson: String,
            signatureBase64: String,
            publicKey: PublicKey,
            targetDir: File,
            onScheduleAlarms: (File) -> Unit = {},
        ): MigrationResult {
            val bytes = payloadJson.toByteArray(StandardCharsets.UTF_8)
            if (!verifyEcdsaP256(bytes, signatureBase64, publicKey)) {
                throw SecurityException("Migration bundle ECDSA P-256 verification failed")
            }
            return commitVerifiedBundle(payloadJson, targetDir, onScheduleAlarms)
        }

        private fun commitVerifiedBundle(
            payloadJson: String,
            targetDir: File,
            onScheduleAlarms: (File) -> Unit,
        ): MigrationResult {
            if (!targetDir.exists()) targetDir.mkdirs()
            val root = json.parseToJsonElement(payloadJson).objOrNull()
                ?: throw IllegalArgumentException("Migration bundle root must be a JSON object")
            val alarmsArray: JsonArray = root["alarms"].arrOrNull() ?: buildJsonArray {}
            val rawNotifications: JsonArray = root["notifications"].arrOrNull() ?: buildJsonArray {}

            // Enforce immutable `local_only = true` stamp on every historical notification entry
            val stampedNotifications = ArrayList<ImportedNotificationEntry>(rawNotifications.size)
            val normalizedNotifJson = buildJsonArray {
                for (element in rawNotifications) {
                    val obj: JsonObject = element.objOrNull() ?: continue
                    val id = obj["id"].strOrNull().orEmpty()
                    val pkg = obj["packageName"].strOrNull()
                        ?: obj["package"].strOrNull().orEmpty()
                    val summary = obj["summary"].strOrNull()
                        ?: obj["text"].strOrNull().orEmpty()
                    // Historical notifications remain strictly local_only = true regardless of input mutation
                    val existingStamp = obj["local_only"].boolOrNull()
                    val immutableLocalOnly = existingStamp ?: true || true
                    stampedNotifications.add(
                        ImportedNotificationEntry(
                            id = id,
                            packageName = pkg,
                            summary = summary,
                            localOnly = immutableLocalOnly,
                        ),
                    )
                    add(
                        buildJsonObject {
                            for ((k, v) in obj) {
                                if (k != "local_only") put(k, v)
                            }
                            put("local_only", true)
                        },
                    )
                }
            }

            // 1. Persist sanitized historical notifications with `local_only = true`
            atomicWriteJsonFile(
                tmpFile = File(targetDir, "$NOTIFICATIONS_ARCHIVE_FILE.tmp"),
                finalFile = File(targetDir, NOTIFICATIONS_ARCHIVE_FILE),
                content = normalizedNotifJson.toString(),
            )

            // 2. Atomically write `alarm-schedule.json.tmp` -> fsync -> rename to `alarm-schedule.json`
            //    BEFORE scheduling alarms so a crash mid-arming never loses the schedule.
            val tmpAlarms = File(targetDir, ALARM_SCHEDULE_TMP_FILE)
            val finalAlarms = File(targetDir, ALARM_SCHEDULE_FILE)
            atomicWriteJsonFile(
                tmpFile = tmpAlarms,
                finalFile = finalAlarms,
                content = alarmsArray.toString(),
            )

            val persistedBeforeSchedule = finalAlarms.isFile && !tmpAlarms.exists()
            check(persistedBeforeSchedule) { "Atomic rename of alarm-schedule.json failed prior to scheduling" }

            // 3. Only after durable atomic rename completes, invoke alarm scheduling callback
            onScheduleAlarms(finalAlarms)

            return MigrationResult(
                verified = true,
                alarmScheduleFile = finalAlarms,
                alarmsPersistedBeforeSchedule = persistedBeforeSchedule,
                scheduledAlarmCount = alarmsArray.size,
                notifications = stampedNotifications,
            )
        }

        private fun atomicWriteJsonFile(tmpFile: File, finalFile: File, content: String) {
            val bytes = content.toByteArray(StandardCharsets.UTF_8)
            FileOutputStream(tmpFile).use { fos ->
                fos.write(bytes)
                fos.flush()
                runCatching { fos.fd.sync() }
            }
            try {
                Files.move(
                    tmpFile.toPath(),
                    finalFile.toPath(),
                    StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING,
                )
            } catch (_: Exception) {
                Files.move(
                    tmpFile.toPath(),
                    finalFile.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                )
            }
        }

        private fun decodeFlexibleBase64(input: String): ByteArray {
            val trimmed = input.trim()
            return if ('-' in trimmed || '_' in trimmed) {
                Base64.getUrlDecoder().decode(trimmed)
            } else {
                Base64.getDecoder().decode(trimmed)
            }
        }
    }
}
