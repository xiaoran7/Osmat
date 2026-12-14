package dev.tanner.osmat.keepalive

import dev.tanner.osmat.privilege.CashierHardFence
import dev.tanner.osmat.privilege.HeraldAssistService
import dev.tanner.osmat.privilege.TwinNotificationListener
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.File
import java.io.FileOutputStream
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.time.Instant
import java.util.Locale

/**
 * On-device Android Agent parity tools & persistence (`OnDeviceFileAndSkillTools.kt`):
 * - Atomic `skills.json` persistence, `/v1/skills` CRUD loopback routes, prompt summary injection & `skill_view`
 * - Confined workspace structured file tools (`list_files`, `read_file`, `write_file`, `edit_file`)
 * - Tier 0 (`android_notifications_read`) & Tier 1 (`phone_assist_read`) read-only sensors (zero-Shizuku fallback)
 * - Manual `/compact [focus]` slash command parser
 *
 * Author: Tanner
 */
internal object OnDeviceFileAndSkillTools {

    private const val FILE_SKILLS_JSON = "skills.json"
    private const val MAX_SKILLS = 64
    private const val MAX_SKILL_CONTENT_CHARS = 16_000
    private const val MAX_READ_BYTES = 256 * 1024
    private const val MAX_WRITE_BYTES = 512 * 1024
    private val FORBIDDEN_PATH_SEGMENTS = setOf(".git", ".ssh", ".osmat-data")
    private val COMPACT_CMD_RE = Regex("^/compact(?:\\s+(.*))?$", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
    private val BINARY_EXTS = setOf("png", "jpg", "jpeg", "webp", "gif", "zip", "gz", "tar", "apk", "so", "bin", "wasm", "pdf", "mp3", "mp4", "db", "sqlite")
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
    private val skillsLock = Any()

    @Serializable
    data class StoredSkillDocument(
        val id: String,
        val name: String,
        val description: String = "",
        val category: String = "custom",
        val content: String = "",
        val enabled: Boolean = true,
        val builtIn: Boolean = false,
        val source: String = "user",
        val updatedAt: String = "",
    ) {
        fun toJsonObject(): JsonObject = buildJsonObject {
            put("id", id)
            put("name", name)
            put("description", description)
            put("category", category)
            put("content", content)
            put("enabled", enabled)
            put("builtIn", builtIn)
            put("source", source)
            put("updatedAt", updatedAt.ifBlank { Instant.now().toString() })
        }
    }

    fun parseManualCompactCommand(prompt: String): String? {
        val m = COMPACT_CMD_RE.matchEntire(prompt.trim()) ?: return null
        return m.groupValues.getOrNull(1)?.trim().orEmpty()
    }

    fun listSkills(configStore: SecureConfigStore): List<StoredSkillDocument> = synchronized(skillsLock) {
        val file = File(configStore.storageDir, FILE_SKILLS_JSON)
        if (!file.isFile) return@synchronized emptyList()
        runCatching { json.decodeFromString<List<StoredSkillDocument>>(file.readText(StandardCharsets.UTF_8)) }
            .getOrDefault(emptyList())
    }

    private fun persistSkillsLocked(configStore: SecureConfigStore, skills: List<StoredSkillDocument>) {
        configStore.storageDir.mkdirs()
        val target = File(configStore.storageDir, FILE_SKILLS_JSON)
        val tmp = File(configStore.storageDir, "$FILE_SKILLS_JSON.tmp")
        val bytes = json.encodeToString(skills.take(MAX_SKILLS)).toByteArray(StandardCharsets.UTF_8)
        FileOutputStream(tmp).use { fos ->
            fos.write(bytes)
            fos.flush()
            runCatching { fos.fd.sync() }
        }
        if (!tmp.renameTo(target)) {
            target.writeBytes(bytes)
            runCatching { tmp.delete() }
        }
    }

    fun upsertSkill(
        configStore: SecureConfigStore,
        id: String,
        name: String,
        description: String,
        category: String,
        content: String,
        enabled: Boolean = true,
    ): StoredSkillDocument = synchronized(skillsLock) {
        val cleanName = name.trim().ifEmpty { id.trim() }.take(80)
        val cleanId = id.trim()
            .ifEmpty { cleanName.lowercase(Locale.US).replace(Regex("[^a-z0-9_-]+"), "-").trim('-') }
            .ifEmpty { "skill-${System.currentTimeMillis()}" }
            .take(64)
        val doc = StoredSkillDocument(
            id = cleanId,
            name = cleanName.ifEmpty { cleanId },
            description = description.trim().take(240),
            category = category.trim().ifEmpty { "custom" }.take(32),
            content = content.take(MAX_SKILL_CONTENT_CHARS),
            enabled = enabled,
            builtIn = false,
            source = "user",
            updatedAt = Instant.now().toString(),
        )
        val current = listSkills(configStore).filterNot { it.id == cleanId }.toMutableList()
        current.add(0, doc)
        persistSkillsLocked(configStore, current)
        doc
    }

    fun toggleSkill(configStore: SecureConfigStore, id: String, enabled: Boolean): StoredSkillDocument? = synchronized(skillsLock) {
        val cleanId = id.trim()
        val current = listSkills(configStore).toMutableList()
        val idx = current.indexOfFirst { it.id == cleanId }
        if (idx < 0) return@synchronized null
        val updated = current[idx].copy(enabled = enabled, updatedAt = Instant.now().toString())
        current[idx] = updated
        persistSkillsLocked(configStore, current)
        updated
    }

    fun deleteSkill(configStore: SecureConfigStore, id: String): Boolean = synchronized(skillsLock) {
        val cleanId = id.trim()
        val current = listSkills(configStore)
        val next = current.filterNot { it.id == cleanId }
        if (next.size == current.size) return@synchronized false
        persistSkillsLocked(configStore, next)
        true
    }

    fun renderEnabledSkillsPrompt(configStore: SecureConfigStore): String {
        val enabled = listSkills(configStore).filter { it.enabled }
        if (enabled.isEmpty()) return ""
        return buildString {
            appendLine("\n[Installed Skills — call `skill_view` for full instructions]")
            for (skill in enabled.take(24)) {
                val desc = skill.description.ifBlank { skill.content.lineSequence().firstOrNull { it.isNotBlank() }?.take(120).orEmpty() }
                appendLine("- ${skill.id} (${skill.name}): $desc")
            }
        }
    }

    fun tryHandleSkillsRoute(
        configStore: SecureConfigStore,
        method: String,
        path: String,
        bodyRaw: String,
        respond: (Int, String) -> Unit,
    ): Boolean {
        if (path != "/v1/skills" && !path.startsWith("/v1/skills/")) return false
        fun parseJsonObj(): JsonObject? = runCatching {
            if (bodyRaw.isBlank()) buildJsonObject {} else json.parseToJsonElement(bodyRaw) as? JsonObject
        }.getOrNull()

        return when {
            method == "GET" && path == "/v1/skills" -> {
                val list = listSkills(configStore)
                respond(200, buildJsonObject {
                    put("ok", true)
                    put("skills", buildJsonArray { list.forEach { add(it.toJsonObject()) } })
                }.toString())
                true
            }
            method == "POST" && path == "/v1/skills" -> {
                val body = parseJsonObj() ?: run {
                    respond(400, """{"ok":false,"error":"invalid_json"}""")
                    return true
                }
                val name = body["name"].strOrNull().orEmpty()
                val id = body["id"].strOrNull().orEmpty()
                val content = body["content"].strOrNull().orEmpty()
                if (name.isBlank() && id.isBlank()) {
                    respond(400, """{"ok":false,"error":"skill_name_required"}""")
                    return true
                }
                val saved = upsertSkill(
                    configStore = configStore,
                    id = id,
                    name = name,
                    description = body["description"].strOrNull().orEmpty(),
                    category = body["category"].strOrNull() ?: "custom",
                    content = content,
                    enabled = body["enabled"].boolOrNull() ?: true,
                )
                val all = listSkills(configStore)
                respond(200, buildJsonObject {
                    put("ok", true)
                    put("skill", saved.toJsonObject())
                    put("skills", buildJsonArray { all.forEach { add(it.toJsonObject()) } })
                }.toString())
                true
            }
            (method == "PATCH" || method == "PUT" || method == "POST") && path.startsWith("/v1/skills/") -> {
                val tail = path.removePrefix("/v1/skills/").trim('/')
                val rawId = tail.substringBefore('/')
                val skillId = runCatching { URLDecoder.decode(rawId, "UTF-8") }.getOrDefault(rawId)
                val body = parseJsonObj() ?: run {
                    respond(400, """{"ok":false,"error":"invalid_json"}""")
                    return true
                }
                val existing = listSkills(configStore).firstOrNull { it.id == skillId }
                val updated = if (body["content"].strOrNull() != null || body["name"].strOrNull() != null || existing == null) {
                    upsertSkill(
                        configStore = configStore,
                        id = skillId,
                        name = body["name"].strOrNull() ?: existing?.name ?: skillId,
                        description = body["description"].strOrNull() ?: existing?.description.orEmpty(),
                        category = body["category"].strOrNull() ?: existing?.category ?: "custom",
                        content = body["content"].strOrNull() ?: existing?.content.orEmpty(),
                        enabled = body["enabled"].boolOrNull() ?: existing?.enabled ?: true,
                    )
                } else {
                    toggleSkill(configStore, skillId, body["enabled"].boolOrNull() ?: !existing.enabled)
                }
                if (updated == null) {
                    respond(404, """{"ok":false,"error":"skill_not_found"}""")
                    return true
                }
                val all = listSkills(configStore)
                respond(200, buildJsonObject {
                    put("ok", true)
                    put("skill", updated.toJsonObject())
                    put("skills", buildJsonArray { all.forEach { add(it.toJsonObject()) } })
                }.toString())
                true
            }
            method == "DELETE" && path.startsWith("/v1/skills/") -> {
                val rawId = path.removePrefix("/v1/skills/").trim('/')
                val skillId = runCatching { URLDecoder.decode(rawId, "UTF-8") }.getOrDefault(rawId)
                val deleted = deleteSkill(configStore, skillId)
                val all = listSkills(configStore)
                respond(if (deleted) 200 else 404, buildJsonObject {
                    put("ok", deleted)
                    put("skills", buildJsonArray { all.forEach { add(it.toJsonObject()) } })
                }.toString())
                true
            }
            else -> false
        }
    }

    private fun resolveWorkspaceFile(workspaceRoot: File, relPath: String, allowRoot: Boolean = false): Pair<File?, String?> {
        val root = workspaceRoot.apply { mkdirs() }.canonicalFile
        val rootPrefix = root.path + File.separator
        val clean = relPath.trim().replace('\\', '/').trimStart('/')
        if (!allowRoot && clean.isEmpty()) return null to "Path is required."
        val segments = clean.split('/').filter { it.isNotEmpty() }
        if (segments.any { it == ".." || it.lowercase(Locale.US) in FORBIDDEN_PATH_SEGMENTS }) {
            return null to "Path escapes workspace or targets a protected directory."
        }
        val candidate = if (clean.isEmpty()) root else File(root, clean)
        val canon = runCatching { candidate.canonicalFile }.getOrNull()
            ?: return null to "Failed to resolve canonical path."
        if (canon.path != root.path && !canon.path.startsWith(rootPrefix)) {
            return null to "Path escapes workspace root."
        }
        return canon to null
    }

    fun executeListFiles(workspaceRoot: File, args: JsonObject): Pair<Boolean, String> {
        val subPath = args["path"].strOrNull() ?: args["subPath"].strOrNull().orEmpty()
        val recursive = args["recursive"].boolOrNull() == true
        val limit = (args["limit"].intOrNull() ?: 120).coerceIn(1, 300)
        val (dir, err) = resolveWorkspaceFile(workspaceRoot, subPath, allowRoot = true)
        if (dir == null || !dir.isDirectory) {
            return false to buildJsonObject { put("ok", false); put("error", err ?: "Directory not found: $subPath") }.toString()
        }
        val rootCanon = workspaceRoot.canonicalFile.path + File.separator
        val out = ArrayList<JsonObject>(minOf(limit, 64))
        fun walk(current: File, depth: Int) {
            if (out.size >= limit || depth > 5) return
            val children = current.listFiles().orEmpty()
                .filter { !it.name.startsWith(".osmat-tmp") && it.name.lowercase(Locale.US) !in FORBIDDEN_PATH_SEGMENTS }
                .sortedWith(compareByDescending<File> { it.isDirectory }.thenBy { it.name.lowercase(Locale.US) })
            for (item in children) {
                if (out.size >= limit) break
                val rel = item.canonicalFile.path.removePrefix(rootCanon).replace('\\', '/')
                out.add(buildJsonObject {
                    put("path", rel)
                    put("isDir", item.isDirectory)
                    if (!item.isDirectory) put("sizeBytes", item.length())
                })
                if (recursive && item.isDirectory) walk(item, depth + 1)
            }
        }
        walk(dir, 0)
        return true to buildJsonObject {
            put("ok", true)
            put("count", out.size)
            put("files", buildJsonArray { out.forEach { add(it) } })
        }.toString()
    }

    fun executeReadFile(workspaceRoot: File, args: JsonObject): Pair<Boolean, String> {
        val relPath = args["path"].strOrNull().orEmpty()
        val (file, err) = resolveWorkspaceFile(workspaceRoot, relPath)
        if (file == null || !file.isFile) {
            return false to buildJsonObject { put("ok", false); put("error", err ?: "File not found: $relPath") }.toString()
        }
        val ext = file.extension.lowercase(Locale.US)
        if (ext in BINARY_EXTS) {
            return false to buildJsonObject { put("ok", false); put("error", "Binary file cannot be read as UTF-8 text: $relPath") }.toString()
        }
        if (file.length() > MAX_READ_BYTES) {
            return false to buildJsonObject { put("ok", false); put("error", "File exceeds ${MAX_READ_BYTES / 1024} KiB limit; inspect slices with exec_shell.") }.toString()
        }
        val lines = file.readText(StandardCharsets.UTF_8).replace("\r\n", "\n").split('\n')
        val startLine = (args["startLine"].intOrNull() ?: 1).coerceIn(1, maxOf(1, lines.size))
        val maxLines = (args["maxLines"].intOrNull() ?: 250).coerceIn(1, 500)
        val endLine = minOf(lines.size, startLine + maxLines - 1)
        val numbered = buildString {
            for (i in startLine..endLine) {
                append(i).append('|').appendLine(lines[i - 1])
            }
        }
        return true to buildJsonObject {
            put("ok", true)
            put("path", relPath.trim())
            put("totalLines", lines.size)
            put("startLine", startLine)
            put("endLine", endLine)
            put("truncated", endLine < lines.size)
            put("content", numbered.take(24_000))
        }.toString()
    }

    fun executeWriteFile(workspaceRoot: File, args: JsonObject): Pair<Boolean, String> {
        val relPath = args["path"].strOrNull().orEmpty()
        val content = args["content"].strOrNull()
            ?: return false to """{"ok":false,"error":"content string is required."}"""
        val (file, err) = resolveWorkspaceFile(workspaceRoot, relPath)
        if (file == null) return false to buildJsonObject { put("ok", false); put("error", err ?: "Invalid path") }.toString()
        val bytes = content.toByteArray(StandardCharsets.UTF_8)
        if (bytes.size > MAX_WRITE_BYTES) {
            return false to buildJsonObject { put("ok", false); put("error", "Content exceeds ${MAX_WRITE_BYTES / 1024} KiB write limit.") }.toString()
        }
        file.parentFile?.mkdirs()
        val tmp = File(file.parentFile, ".osmat-tmp-${System.nanoTime()}")
        FileOutputStream(tmp).use { fos ->
            fos.write(bytes)
            fos.flush()
            runCatching { fos.fd.sync() }
        }
        if (!tmp.renameTo(file)) {
            file.writeBytes(bytes)
            runCatching { tmp.delete() }
        }
        val lineCount = if (content.isEmpty()) 0 else content.count { it == '\n' } + 1
        return true to buildJsonObject {
            put("ok", true); put("path", relPath.trim()); put("bytesWritten", bytes.size); put("lines", lineCount)
        }.toString()
    }

    fun executeEditFile(workspaceRoot: File, args: JsonObject): Pair<Boolean, String> {
        val relPath = args["path"].strOrNull().orEmpty()
        val oldText = args["oldText"].strOrNull().orEmpty()
        val newText = args["newText"].strOrNull() ?: ""
        val replaceAll = args["replaceAll"].boolOrNull() == true
        if (oldText.isEmpty()) return false to """{"ok":false,"error":"Non-empty oldText is required."}"""
        val (file, err) = resolveWorkspaceFile(workspaceRoot, relPath)
        if (file == null || !file.isFile) {
            return false to buildJsonObject { put("ok", false); put("error", err ?: "File not found: $relPath") }.toString()
        }
        val raw = file.readText(StandardCharsets.UTF_8)
        val useCrlf = raw.contains("\r\n")
        val normalized = raw.replace("\r\n", "\n")
        val oldNorm = oldText.replace("\r\n", "\n")
        val newNorm = newText.replace("\r\n", "\n")
        val firstIdx = normalized.indexOf(oldNorm)
        if (firstIdx < 0) {
            return false to buildJsonObject {
                put("ok", false)
                put("error", "oldText not found in \"$relPath\". Re-read the file with read_file to verify exact content.")
            }.toString()
        }
        val secondIdx = normalized.indexOf(oldNorm, firstIdx + oldNorm.length)
        if (secondIdx >= 0 && !replaceAll) {
            return false to buildJsonObject {
                put("ok", false)
                put("error", "oldText matched multiple locations in \"$relPath\". Include more surrounding context or set replaceAll=true.")
            }.toString()
        }
        val updatedLf = if (replaceAll) normalized.replace(oldNorm, newNorm)
        else normalized.substring(0, firstIdx) + newNorm + normalized.substring(firstIdx + oldNorm.length)
        val finalText = if (useCrlf) updatedLf.replace("\n", "\r\n") else updatedLf
        val bytes = finalText.toByteArray(StandardCharsets.UTF_8)
        val tmp = File(file.parentFile, ".osmat-tmp-${System.nanoTime()}")
        FileOutputStream(tmp).use { fos -> fos.write(bytes); fos.flush(); runCatching { fos.fd.sync() } }
        if (!tmp.renameTo(file)) {
            file.writeBytes(bytes)
            runCatching { tmp.delete() }
        }
        return true to buildJsonObject {
            put("ok", true); put("path", relPath.trim()); put("bytesWritten", bytes.size)
        }.toString()
    }

    fun executeSkillView(configStore: SecureConfigStore, args: JsonObject): Pair<Boolean, String> {
        val query = (args["id"].strOrNull() ?: args["name"].strOrNull()).orEmpty().trim()
        val all = listSkills(configStore)
        if (query.isEmpty()) {
            return true to buildJsonObject {
                put("ok", true)
                put("skills", buildJsonArray {
                    all.forEach { s ->
                        add(buildJsonObject {
                            put("id", s.id); put("name", s.name); put("enabled", s.enabled); put("description", s.description)
                        })
                    }
                })
            }.toString()
        }
        val matched = all.firstOrNull { it.id.equals(query, ignoreCase = true) || it.name.equals(query, ignoreCase = true) }
            ?: return false to buildJsonObject { put("ok", false); put("error", "Skill not found: $query") }.toString()
        return true to buildJsonObject {
            put("ok", true)
            put("skill", matched.toJsonObject())
        }.toString()
    }

    fun executeReadNotifications(args: JsonObject): Pair<Boolean, String> {
        val limit = (args["limit"].intOrNull() ?: 20).coerceIn(1, 50)
        val pkgFilter = args["packageName"].strOrNull()?.trim().orEmpty()
        val items = TwinNotificationListener.recentSnapshots()
            .asReversed()
            .filter { pkgFilter.isEmpty() || it.packageName.equals(pkgFilter, ignoreCase = true) }
            .take(limit)
        return true to buildJsonObject {
            put("ok", true)
            put("count", items.size)
            put("notifications", buildJsonArray {
                for (n in items) {
                    val sensitive = CashierHardFence.evaluateScreen(n.packageName, null, listOf(n.title, n.text), false).blocked
                    add(buildJsonObject {
                        put("packageName", n.packageName)
                        put("title", if (sensitive) "[REDACTED_SENSITIVE_NOTIFICATION]" else n.title)
                        put("text", if (sensitive) "[REDACTED_BY_CASHIER_HARD_FENCE]" else n.text)
                        put("postedAtMs", n.postedAtMs)
                    })
                }
            })
        }.toString()
    }

    fun executeReadAssistSnapshot(): Pair<Boolean, String> {
        val snap = HeraldAssistService.latestSnapshot
            ?: return false to buildJsonObject {
                put("ok", false)
                put("code", "ASSIST_SNAPSHOT_UNAVAILABLE")
                put("error", "No foreground AssistStructure snapshot captured yet. Trigger Osmat as the digital assistant or enable Shizuku for active observation.")
            }.toString()
        val fence = CashierHardFence.evaluateScreen(snap.packageName, snap.activityName, snap.visibleTexts, snap.hasPasswordNode)
        if (fence.blocked) {
            return false to buildJsonObject {
                put("ok", false)
                put("code", "CASHIER_HARD_FENCE_BLOCKED")
                put("packageName", snap.packageName)
                put("error", "Blocked by CashierHardFence (${fence.reasonCode ?: "CASHIER_FENCE"}): sensitive screen content redacted.")
            }.toString()
        }
        return true to buildJsonObject {
            put("ok", true)
            put("source", "tier1_assist_foreground")
            put("packageName", snap.packageName)
            put("activityName", snap.activityName.orEmpty())
            put("capturedAtMs", snap.capturedAtMs)
            put("visibleTexts", buildJsonArray { snap.visibleTexts.take(80).forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } })
        }.toString()
    }
}
