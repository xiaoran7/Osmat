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
import java.nio.file.Files
import java.nio.file.NoSuchFileException
import java.nio.file.attribute.BasicFileAttributes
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
    private val COMPACT_CMD_RE = Regex("^/compact(?:\\s+(.*))?$", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
    private val BINARY_EXTS = setOf("png", "jpg", "jpeg", "webp", "gif", "zip", "gz", "tar", "apk", "so", "bin", "wasm", "pdf", "mp3", "mp4", "db", "sqlite")
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
    private val skillsLock = Any()
    private var skillsCache: SkillsCacheEntry? = null

    private data class SkillsFileFingerprint(
        val canonicalPath: String,
        val exists: Boolean,
        val length: Long,
        val lastModified: Instant,
        val fileKey: Any?,
    )

    private data class SkillsCacheEntry(
        val fingerprint: SkillsFileFingerprint,
        val skills: List<StoredSkillDocument>,
        val enabledPrompt: String,
    )

    @Serializable
    data class StoredSkillDocument(
        val id: String,
        val name: String,
        val description: String = "",
        val category: String = "custom",
        val content: String = "",
        val enabled: Boolean = true,
        val autoLoad: Boolean = false,
        val builtIn: Boolean = false,
        val source: String = "user",
        val updatedAt: String = "",
    ) {
        fun toJsonObject(): JsonObject = buildJsonObject {
            put("id", id)
            put("name", name)
            put("summary", description)
            put("description", description)
            put("category", category)
            put("content", content)
            put("enabled", enabled)
            put("autoLoad", autoLoad)
            put("builtin", builtIn)
            put("builtIn", builtIn)
            put("source", source)
            put("updatedAt", updatedAt.ifBlank { Instant.now().toString() })
        }
    }

    fun parseManualCompactCommand(prompt: String): String? {
        val m = COMPACT_CMD_RE.matchEntire(prompt.trim()) ?: return null
        return m.groupValues.getOrNull(1)?.trim().orEmpty()
    }

    private fun fingerprintOf(file: File): SkillsFileFingerprint {
        val canonicalPath = runCatching { file.canonicalPath }.getOrElse { file.absolutePath }
        fun missing() = SkillsFileFingerprint(
            canonicalPath = canonicalPath,
            exists = false,
            length = -1L,
            lastModified = Instant.EPOCH,
            fileKey = null,
        )
        return try {
            val attrs = Files.readAttributes(file.toPath(), BasicFileAttributes::class.java)
            if (attrs.isRegularFile) {
                SkillsFileFingerprint(
                    canonicalPath = canonicalPath,
                    exists = true,
                    length = attrs.size(),
                    lastModified = attrs.lastModifiedTime().toInstant(),
                    fileKey = attrs.fileKey(),
                )
            } else {
                missing()
            }
        } catch (_: NoSuchFileException) {
            missing()
        } catch (_: Throwable) {
            if (file.isFile) {
                SkillsFileFingerprint(
                    canonicalPath = canonicalPath,
                    exists = true,
                    length = file.length(),
                    lastModified = Instant.ofEpochMilli(file.lastModified()),
                    fileKey = null,
                )
            } else {
                missing()
            }
        }
    }

    private fun buildEnabledSkillsPrompt(skills: List<StoredSkillDocument>): String {
        val enabled = skills.filter { it.enabled }
        if (enabled.isEmpty()) return ""
        return buildString {
            appendLine("\n[Installed Skills — call `skill_view` for full instructions]")
            for (skill in enabled.take(24)) {
                val desc = skill.description.ifBlank { skill.content.lineSequence().firstOrNull { it.isNotBlank() }?.take(120).orEmpty() }
                appendLine("- ${skill.id} (${skill.name}): $desc")
            }
        }
    }

    private fun loadSkillsEntryLocked(configStore: SecureConfigStore): SkillsCacheEntry {
        val file = File(configStore.storageDir, FILE_SKILLS_JSON)
        val fp = fingerprintOf(file)
        skillsCache?.let { cached ->
            if (cached.fingerprint == fp) return cached
        }
        if (!fp.exists) {
            val emptyEntry = SkillsCacheEntry(fp, emptyList(), "")
            skillsCache = emptyEntry
            return emptyEntry
        }
        val decoded = runCatching {
            json.decodeFromString<List<StoredSkillDocument>>(file.readText(StandardCharsets.UTF_8))
        }.getOrNull()
        if (decoded == null) {
            if (skillsCache?.fingerprint?.canonicalPath == fp.canonicalPath) {
                skillsCache = null
            }
            return SkillsCacheEntry(fp, emptyList(), "")
        }
        val entry = SkillsCacheEntry(fp, decoded, buildEnabledSkillsPrompt(decoded))
        skillsCache = entry
        return entry
    }

    fun listSkills(configStore: SecureConfigStore): List<StoredSkillDocument> = synchronized(skillsLock) {
        loadSkillsEntryLocked(configStore).skills
    }

    private fun persistSkillsLocked(
        configStore: SecureConfigStore,
        skills: List<StoredSkillDocument>,
    ): List<StoredSkillDocument> {
        configStore.storageDir.mkdirs()
        val trimmed = skills.take(MAX_SKILLS)
        val target = File(configStore.storageDir, FILE_SKILLS_JSON)
        val tmp = File(configStore.storageDir, "$FILE_SKILLS_JSON.tmp")
        val bytes = json.encodeToString(trimmed).toByteArray(StandardCharsets.UTF_8)
        try {
            FileOutputStream(tmp).use { fos ->
                fos.write(bytes)
                fos.flush()
                runCatching { fos.fd.sync() }
            }
            if (!tmp.renameTo(target)) {
                target.writeBytes(bytes)
                runCatching { tmp.delete() }
            }
        } catch (t: Throwable) {
            skillsCache = null
            throw t
        }
        skillsCache = SkillsCacheEntry(
            fingerprint = fingerprintOf(target),
            skills = trimmed,
            enabledPrompt = buildEnabledSkillsPrompt(trimmed),
        )
        return trimmed
    }

    private fun upsertSkillLocked(
        configStore: SecureConfigStore,
        current: List<StoredSkillDocument>,
        id: String,
        name: String,
        description: String,
        category: String,
        content: String,
        enabled: Boolean,
        autoLoad: Boolean = false,
    ): Pair<StoredSkillDocument, List<StoredSkillDocument>> {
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
            autoLoad = autoLoad,
            builtIn = false,
            source = "user",
            updatedAt = Instant.now().toString(),
        )
        val next = current.filterNot { it.id == cleanId }.toMutableList()
        next.add(0, doc)
        val persisted = persistSkillsLocked(configStore, next)
        return doc to persisted
    }

    private fun toggleSkillLocked(
        configStore: SecureConfigStore,
        current: List<StoredSkillDocument>,
        id: String,
        enabled: Boolean,
    ): Pair<StoredSkillDocument?, List<StoredSkillDocument>> {
        val cleanId = id.trim()
        val idx = current.indexOfFirst { it.id == cleanId }
        if (idx < 0) return null to current
        val next = current.toMutableList()
        val updated = next[idx].copy(enabled = enabled, updatedAt = Instant.now().toString())
        next[idx] = updated
        val persisted = persistSkillsLocked(configStore, next)
        return updated to persisted
    }

    private fun deleteSkillWithList(
        configStore: SecureConfigStore,
        id: String,
    ): Pair<Boolean, List<StoredSkillDocument>> = synchronized(skillsLock) {
        val cleanId = id.trim()
        val current = loadSkillsEntryLocked(configStore).skills
        val next = current.filterNot { it.id == cleanId }
        if (next.size == current.size) return@synchronized false to current
        val persisted = persistSkillsLocked(configStore, next)
        true to persisted
    }

    private fun upsertSkillWithList(
        configStore: SecureConfigStore,
        id: String,
        name: String,
        description: String,
        category: String,
        content: String,
        enabled: Boolean = true,
        autoLoad: Boolean = false,
    ): Pair<StoredSkillDocument, List<StoredSkillDocument>> = synchronized(skillsLock) {
        val current = loadSkillsEntryLocked(configStore).skills
        upsertSkillLocked(configStore, current, id, name, description, category, content, enabled, autoLoad)
    }

    private fun patchSkillWithList(
        configStore: SecureConfigStore,
        skillId: String,
        body: JsonObject,
    ): Pair<StoredSkillDocument?, List<StoredSkillDocument>> = synchronized(skillsLock) {
        val current = loadSkillsEntryLocked(configStore).skills
        val existing = current.firstOrNull { it.id == skillId }
        val hasMetadataOrContentUpdate =
            body["name"].strOrNull() != null ||
                body["content"].strOrNull() != null ||
                body["summary"].strOrNull() != null ||
                body["description"].strOrNull() != null ||
                body["category"].strOrNull() != null ||
                body["autoLoad"].boolOrNull() != null
        if (hasMetadataOrContentUpdate || existing == null) {
            upsertSkillLocked(
                configStore = configStore,
                current = current,
                id = skillId,
                name = body["name"].strOrNull() ?: existing?.name ?: skillId,
                description = body["summary"].strOrNull()
                    ?: body["description"].strOrNull()
                    ?: existing?.description.orEmpty(),
                category = body["category"].strOrNull() ?: existing?.category ?: "custom",
                content = body["content"].strOrNull() ?: existing?.content.orEmpty(),
                enabled = body["enabled"].boolOrNull() ?: existing?.enabled ?: true,
                autoLoad = body["autoLoad"].boolOrNull() ?: existing?.autoLoad ?: false,
            )
        } else {
            toggleSkillLocked(configStore, current, skillId, body["enabled"].boolOrNull() ?: !existing.enabled)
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
        autoLoad: Boolean = false,
    ): StoredSkillDocument = upsertSkillWithList(configStore, id, name, description, category, content, enabled, autoLoad).first

    fun toggleSkill(configStore: SecureConfigStore, id: String, enabled: Boolean): StoredSkillDocument? = synchronized(skillsLock) {
        val current = loadSkillsEntryLocked(configStore).skills
        toggleSkillLocked(configStore, current, id, enabled).first
    }

    fun deleteSkill(configStore: SecureConfigStore, id: String): Boolean = deleteSkillWithList(configStore, id).first

    fun renderEnabledSkillsPrompt(configStore: SecureConfigStore): String = synchronized(skillsLock) {
        loadSkillsEntryLocked(configStore).enabledPrompt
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
                val (saved, all) = upsertSkillWithList(
                    configStore = configStore,
                    id = id,
                    name = name,
                    description = body["summary"].strOrNull() ?: body["description"].strOrNull().orEmpty(),
                    category = body["category"].strOrNull() ?: "custom",
                    content = content,
                    enabled = body["enabled"].boolOrNull() ?: true,
                    autoLoad = body["autoLoad"].boolOrNull() ?: false,
                )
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
                val (updated, all) = patchSkillWithList(configStore, skillId, body)
                if (updated == null) {
                    respond(404, """{"ok":false,"error":"skill_not_found"}""")
                    return true
                }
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
                val (deleted, all) = deleteSkillWithList(configStore, skillId)
                respond(if (deleted) 200 else 404, buildJsonObject {
                    put("ok", deleted)
                    put("skills", buildJsonArray { all.forEach { add(it.toJsonObject()) } })
                }.toString())
                true
            }
            else -> false
        }
    }

    fun executeListFiles(workspaceRoot: File, args: JsonObject): Pair<Boolean, String> {
        val subPath = args["path"].strOrNull() ?: args["subPath"].strOrNull().orEmpty()
        val recursive = args["recursive"].boolOrNull() == true
        val limit = (args["limit"].intOrNull() ?: 120).coerceIn(1, 300)
        val (dir, err) = WorkspacePathGuard.resolveWorkspacePath(workspaceRoot, subPath, allowRoot = true)
        if (dir == null || !dir.isDirectory) {
            return false to buildJsonObject { put("ok", false); put("error", err ?: "Directory not found: $subPath") }.toString()
        }
        val rootCanon = WorkspacePathGuard.canonicalizeRoot(workspaceRoot)
            ?: return false to buildJsonObject { put("ok", false); put("error", "Failed to resolve workspace root.") }.toString()
        val visitedDirs = hashSetOf(dir.path)
        val out = ArrayList<JsonObject>(minOf(limit, 64))
        fun walk(current: File, depth: Int) {
            if (out.size >= limit || depth > 5) return
            val children = current.listFiles().orEmpty()
                .mapNotNull { item -> WorkspacePathGuard.resolveConfinedChild(rootCanon, item)?.let { item to it } }
                .sortedWith(
                    compareByDescending<Pair<File, WorkspacePathGuard.ConfinedChild>> { it.second.canonicalFile.isDirectory }
                        .thenBy { it.first.name.lowercase(Locale.US) },
                )
            for ((_, confined) in children) {
                if (out.size >= limit) break
                val canon = confined.canonicalFile
                val isDir = canon.isDirectory
                if (isDir && !visitedDirs.add(canon.path)) continue
                out.add(buildJsonObject {
                    put("path", confined.relativePath)
                    put("isDir", isDir)
                    if (!isDir) put("sizeBytes", canon.length())
                })
                if (recursive && isDir) walk(canon, depth + 1)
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
        val (file, err) = WorkspacePathGuard.resolveWorkspacePath(workspaceRoot, relPath)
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
        val (file, err) = WorkspacePathGuard.resolveWorkspacePath(workspaceRoot, relPath)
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
        val (file, err) = WorkspacePathGuard.resolveWorkspacePath(workspaceRoot, relPath)
        if (file == null || !file.isFile) {
            return false to buildJsonObject { put("ok", false); put("error", err ?: "File not found: $relPath") }.toString()
        }
        val ext = file.extension.lowercase(Locale.US)
        if (ext in BINARY_EXTS) {
            return false to buildJsonObject { put("ok", false); put("error", "Binary file cannot be edited as UTF-8 text: $relPath") }.toString()
        }
        if (file.length() > MAX_READ_BYTES) {
            return false to buildJsonObject { put("ok", false); put("error", "File exceeds ${MAX_READ_BYTES / 1024} KiB limit; inspect slices with exec_shell.") }.toString()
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
        if (newNorm.length > oldNorm.length) {
            val delta = (newNorm.length - oldNorm.length).toLong()
            var projectedChars = normalized.length.toLong() + delta
            if (replaceAll) {
                var nextIdx = secondIdx
                while (nextIdx >= 0 && projectedChars <= MAX_WRITE_BYTES) {
                    projectedChars += delta
                    nextIdx = normalized.indexOf(oldNorm, nextIdx + oldNorm.length)
                }
            }
            if (projectedChars > MAX_WRITE_BYTES) {
                return false to buildJsonObject { put("ok", false); put("error", "Content exceeds ${MAX_WRITE_BYTES / 1024} KiB write limit.") }.toString()
            }
        }
        val updatedLf = if (replaceAll) normalized.replace(oldNorm, newNorm)
        else normalized.substring(0, firstIdx) + newNorm + normalized.substring(firstIdx + oldNorm.length)
        val finalText = if (useCrlf) updatedLf.replace("\n", "\r\n") else updatedLf
        val bytes = finalText.toByteArray(StandardCharsets.UTF_8)
        if (bytes.size > MAX_WRITE_BYTES) {
            return false to buildJsonObject { put("ok", false); put("error", "Content exceeds ${MAX_WRITE_BYTES / 1024} KiB write limit.") }.toString()
        }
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
