package dev.tanner.osmat.privilege

import android.content.Context
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.nio.ByteBuffer
import java.nio.CharBuffer
import java.nio.charset.CharsetDecoder
import java.nio.charset.CodingErrorAction
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Future
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.Semaphore
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Zero-dependency built-in POSIX terminal engine for Osmat Android Edge v2.0.0.
 *
 * Author: Tanner
 *
 * Works out-of-the-box on any Android device via `/system/bin/sh` inside
 * `File(context.filesDir, "workspace")` with persistent per-session `cwd` tracking,
 * `checkNoSleepPolling` guard, `<= 128 KB` output caps, bounded timeouts (`default 20s`,
 * `max 60s`), and optional `engine = "shizuku-shell"` (`uid=2000`) execution.
 */
class EmbeddedPosixShell(
    val workspaceRoot: File,
    private val shizukuRunner: (suspend (argv: List<String>, timeoutMs: Long, idempotent: Boolean) -> ShizukuBinderManager.ShizukuExecResult)? = null,
    private val posixShellPath: String = resolvePosixShellBinary(),
    val termuxBootstrap: EmbeddedTermuxBootstrap? = null,
    private val shizukuManager: ShizukuBinderManager? = null,
    private val shizukuController: ShizukuController? = shizukuManager?.controller,
) {

    constructor(
        context: Context,
        shizukuManager: ShizukuBinderManager = ShizukuBinderManager.getInstance(context),
        termuxBootstrap: EmbeddedTermuxBootstrap = EmbeddedTermuxBootstrap(context),
    ) : this(
        workspaceRoot = File(context.applicationContext.filesDir, "workspace"),
        shizukuRunner = { argv, timeoutMs, idempotent ->
            shizukuManager.execAllowlisted(argv, timeoutMs, idempotent)
        },
        termuxBootstrap = termuxBootstrap,
        shizukuManager = shizukuManager,
        shizukuController = shizukuManager.controller,
    )

    data class ShellExecOutcome(
        val ok: Boolean,
        val exitCode: Int,
        val stdout: String,
        val stderr: String,
        val cwd: String,
        val engine: String,
        val timedOut: Boolean = false,
        val errorCode: String? = null,
        val durationMs: Long = 0L,
    ) {
        fun toJson(): JsonObject = buildJsonObject {
            put("ok", ok)
            put("exitCode", exitCode)
            put("stdout", stdout)
            put("stderr", stderr)
            put("cwd", cwd)
            put("engine", engine)
            put("timedOut", timedOut)
            put("durationMs", durationMs)
            if (!errorCode.isNullOrBlank()) put("code", errorCode)
        }
    }

    private val tmpDir: File = File(workspaceRoot, ".tmp")
    private val sessionCwds = ConcurrentHashMap<String, File>()

    init {
        runCatching {
            workspaceRoot.mkdirs()
            tmpDir.mkdirs()
        }
    }

    fun currentCwd(sessionId: String = DEFAULT_SESSION_ID): File {
        val key = sessionId.trim().ifEmpty { DEFAULT_SESSION_ID }
        return sessionCwds[key]?.takeIf { it.isDirectory } ?: workspaceRoot.also {
            it.mkdirs()
            sessionCwds[key] = it
        }
    }

    private fun failedOutcome(
        exitCode: Int,
        stderr: String,
        cwd: String,
        engine: String,
        errorCode: String,
        durationMs: Long = 0L,
    ) = ShellExecOutcome(false, exitCode, "", stderr, cwd, engine, timedOut = false, errorCode = errorCode, durationMs = durationMs)

    suspend fun execute(
        command: String,
        sessionId: String = DEFAULT_SESSION_ID,
        engine: String = ENGINE_POSIX,
        timeoutMs: Long = DEFAULT_TIMEOUT_MS,
        onOutputDelta: ((stream: String, delta: String) -> Unit)? = null,
        onActiveProcess: ((Process?) -> Unit)? = null,
        workdir: String? = null,
    ): ShellExecOutcome = withContext(Dispatchers.IO) {
        currentCoroutineContext().ensureActive()
        val startedAt = System.currentTimeMillis()
        val sessionKey = sessionId.trim().ifEmpty { DEFAULT_SESSION_ID }
        val normalizedEngine = engine.trim().lowercase(Locale.ROOT).ifEmpty { ENGINE_POSIX }
        val boundedTimeout = timeoutMs.coerceIn(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)
        val trimmedCmd = command.trim()

        if (trimmedCmd.isEmpty()) {
            return@withContext failedOutcome(-2, "Command must not be empty.", currentCwd(sessionKey).absolutePath, normalizedEngine, "EMPTY_COMMAND")
        }
        checkNoSleepPolling(trimmedCmd)?.let { violation ->
            return@withContext failedOutcome(-2, violation, currentCwd(sessionKey).absolutePath, normalizedEngine, "SLEEP_POLLING_FORBIDDEN")
        }
        if (normalizedEngine == ENGINE_SHIZUKU_SHELL) {
            return@withContext executeShizukuShell(trimmedCmd, sessionKey, boundedTimeout, startedAt)
        }

        val sessionCwd = currentCwd(sessionKey)
        if (workdir != null && (workdir.contains('\r') || workdir.contains('\n') || workdir.contains('\u0000'))) {
            return@withContext failedOutcome(-2, "Invalid workdir: control characters are not allowed.", sessionCwd.absolutePath, normalizedEngine, "INVALID_WORKDIR")
        }
        val trimmedWorkdir = workdir?.trim().orEmpty()
        val hasExplicitWorkdir = trimmedWorkdir.isNotEmpty()
        val startDir = if (hasExplicitWorkdir) {
            val rawFile = File(trimmedWorkdir)
            val candidate = if (rawFile.isAbsolute) rawFile else File(sessionCwd, trimmedWorkdir)
            val resolved = runCatching { candidate.canonicalFile }.getOrElse {
                return@withContext failedOutcome(-2, "Invalid workdir '$trimmedWorkdir': ${it.message ?: it::class.java.simpleName}", sessionCwd.absolutePath, normalizedEngine, "INVALID_WORKDIR")
            }
            if (!resolved.exists()) {
                return@withContext failedOutcome(-2, "Invalid workdir '$trimmedWorkdir': directory does not exist.", sessionCwd.absolutePath, normalizedEngine, "INVALID_WORKDIR")
            }
            if (!resolved.isDirectory) {
                return@withContext failedOutcome(-2, "Invalid workdir '$trimmedWorkdir': path is not a directory.", sessionCwd.absolutePath, normalizedEngine, "INVALID_WORKDIR")
            }
            resolved
        } else {
            sessionCwd
        }
        val pwdAssign = if (File.separatorChar == '\\') "__osmat_pwd=\$(pwd -W 2>/dev/null || pwd)" else "__osmat_pwd=\$PWD"
        val wrappedCommand = "$trimmedCmd\n__osmat_ec=\$?\n$pwdAssign\nif [ -n \"\$$ENV_PWD_FILE\" ] && printf '%s\\n' \"\$__osmat_pwd\" > \"\$$ENV_PWD_FILE\" 2>/dev/null; then :; else printf '\\n$PWD_SENTINEL_PREFIX%s\\n' \"\$__osmat_pwd\"; fi\nexit \$__osmat_ec"

        val bootstrap = termuxBootstrap
        val embeddedStatus = if (bootstrap != null && (normalizedEngine == ENGINE_EMBEDDED_TERMUX || normalizedEngine == ENGINE_POSIX)) {
            val current = bootstrap.status()
            if (current.state == EmbeddedTermuxBootstrap.STATE_NOT_EXTRACTED) {
                bootstrap.ensureInstalledAsync()
            } else {
                current
            }
        } else null
        if (normalizedEngine == ENGINE_EMBEDDED_TERMUX && embeddedStatus?.ready != true) {
            val isInstalling = embeddedStatus?.state == EmbeddedTermuxBootstrap.STATE_INSTALLING
            val errMsg = if (isInstalling) "Embedded Termux distribution is extracting in the background; please retry shortly."
            else embeddedStatus?.lastError ?: "Embedded Termux distribution archive is not bundled in this APK."
            return@withContext failedOutcome(-1, errMsg, startDir.absolutePath, ENGINE_EMBEDDED_TERMUX, embeddedStatus?.state ?: EmbeddedTermuxBootstrap.STATE_ARCHIVE_MISSING, System.currentTimeMillis() - startedAt)
        }

        val embeddedBashPath = embeddedStatus?.takeIf { it.ready }?.bashPath?.takeIf { it.isNotBlank() }
        val useEmbeddedTermux = embeddedBashPath != null
        val effectiveShell = embeddedBashPath ?: posixShellPath
        val effectiveEngine = if (useEmbeddedTermux) ENGINE_EMBEDDED_TERMUX else ENGINE_POSIX

        val scriptFile = if (File.separatorChar == '\\') {
            runCatching {
                tmpDir.mkdirs()
                File.createTempFile(CMD_SCRIPT_PREFIX, ".sh", tmpDir).apply {
                    writeText(wrappedCommand + "\n", Charsets.UTF_8)
                }
            }.getOrNull()
        } else {
            null
        }
        val pb = if (scriptFile != null) {
            ProcessBuilder(effectiveShell, scriptFile.absolutePath).directory(startDir)
        } else {
            ProcessBuilder(effectiveShell, "-c", wrappedCommand).directory(startDir)
        }
        pb.environment().apply {
            if (useEmbeddedTermux && bootstrap != null) putAll(bootstrap.buildEnvironment(get("PATH")))
            else { put("HOME", workspaceRoot.absolutePath); put("TMPDIR", tmpDir.absolutePath); put("TERM", "xterm-256color"); put("LANG", "en_US.UTF-8") }
        }

        while (!processPermits.tryAcquire(50L, TimeUnit.MILLISECONDS)) {
            currentCoroutineContext().ensureActive()
        }
        val pwdFile = runCatching {
            tmpDir.mkdirs()
            File.createTempFile(PWD_FILE_PREFIX, ".tmp", tmpDir)
        }.getOrNull()
        if (pwdFile != null) {
            pb.environment()[ENV_PWD_FILE] = pwdFile.absolutePath
        }
        val proc = try {
            pb.start()
        } catch (e: Throwable) {
            runCatching { pwdFile?.delete() }
            runCatching { scriptFile?.delete() }
            processPermits.release()
            if (e is Exception) {
                return@withContext failedOutcome(-1, "Failed to spawn shell ($effectiveShell): ${e.message ?: e::class.java.simpleName}", startDir.absolutePath, effectiveEngine, "SHELL_SPAWN_FAILED", System.currentTimeMillis() - startedAt)
            }
            throw e
        }

        val outBuffer = ConcurrentByteBuffer(MAX_OUTPUT_BYTES)
        val errBuffer = ConcurrentByteBuffer(MAX_OUTPUT_BYTES)
        var outFuture: Future<*>? = null
        var errFuture: Future<*>? = null
        val killLock = Any()
        val treeTerminated = AtomicBoolean(false)
        val terminateOnce = {
            synchronized(killLock) {
                if (treeTerminated.compareAndSet(false, true)) {
                    ProcessTreeReaper.terminateProcessTree(proc)
                }
            }
        }
        val cancelHandle = currentCoroutineContext()[Job]?.invokeOnCompletion { cause ->
            if (cause != null) {
                ProcessTreeReaper.submitTermination(terminateOnce)
            }
        }
        try {
            onActiveProcess?.invoke(proc)
            currentCoroutineContext().ensureActive()
            runCatching { proc.outputStream.close() }
            outFuture = drainBoundedAsync(proc.inputStream, outBuffer, "stdout", onOutputDelta)
            errFuture = drainBoundedAsync(proc.errorStream, errBuffer, "stderr", onOutputDelta)
            val finished = waitForProcessCancellable(proc, boundedTimeout, terminateOnce)
            if (!currentCoroutineContext().isActive) {
                runCatching { terminateOnce() }
                throw CancellationException("Shell command cancelled")
            }
            if (!finished) {
                terminateOnce()
            }
            runCatching { outFuture.get(200, TimeUnit.MILLISECONDS) }
            runCatching { errFuture.get(200, TimeUnit.MILLISECONDS) }
            runCatching { proc.inputStream.close() }
            runCatching { proc.errorStream.close() }
            outFuture.cancel(true)
            errFuture.cancel(true)

            val rawStdout = outBuffer.snapshot().toString(Charsets.UTF_8)
            val rawStderr = errBuffer.snapshot().toString(Charsets.UTF_8)

            val (cleanStdout, sentinelCwd) = extractAndStripPwdSentinel(rawStdout, startDir)
            val updatedCwd = pwdFile?.let { readCwdFromFile(it, startDir) } ?: sentinelCwd
            if (!hasExplicitWorkdir && updatedCwd.isDirectory) {
                sessionCwds[sessionKey] = updatedCwd
            }
            val exitCode = if (!finished) -1 else runCatching { proc.exitValue() }.getOrDefault(-1)
            val duration = System.currentTimeMillis() - startedAt
            val reportedCwd = if (hasExplicitWorkdir) {
                (if (updatedCwd.isDirectory) updatedCwd else startDir).absolutePath
            } else {
                sessionCwds[sessionKey]?.absolutePath ?: startDir.absolutePath
            }
            ShellExecOutcome(
                ok = finished && exitCode == 0,
                exitCode = exitCode,
                stdout = cleanStdout,
                stderr = if (!finished && rawStderr.isBlank()) {
                    "Command timed out after ${boundedTimeout}ms."
                } else {
                    rawStderr
                },
                cwd = reportedCwd,
                engine = effectiveEngine,
                timedOut = !finished,
                errorCode = if (!finished) "COMMAND_TIMEOUT" else null,
                durationMs = duration,
            )
        } finally {
            cancelHandle?.dispose()
            onActiveProcess?.invoke(null)
            runCatching { if (proc.isAlive) terminateOnce() }
            outFuture?.cancel(true)
            errFuture?.cancel(true)
            runCatching { proc.inputStream.close() }
            runCatching { proc.errorStream.close() }
            runCatching { pwdFile?.delete() }
            runCatching { scriptFile?.delete() }
            processPermits.release()
        }
    }

    private suspend fun waitForProcessCancellable(proc: Process, timeoutMs: Long, onTerminate: () -> Unit): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (true) {
            if (!currentCoroutineContext().isActive) {
                runCatching { onTerminate() }
                return false
            }
            val remaining = deadline - System.currentTimeMillis()
            if (remaining <= 0L) return !proc.isAlive
            val slice = minOf(remaining, 120L)
            if (proc.waitFor(slice, TimeUnit.MILLISECONDS)) {
                return true
            }
        }
    }

    private suspend fun executeShizukuShell(
        rawCommand: String,
        sessionKey: String,
        timeoutMs: Long,
        startedAt: Long,
    ): ShellExecOutcome {
        val cwdPath = currentCwd(sessionKey).absolutePath
        val runner = shizukuRunner ?: return failedOutcome(-1, "Shizuku shell runner is not attached.", cwdPath, ENGINE_SHIZUKU_SHELL, "SHIZUKU_UNAVAILABLE")
        val tokens = try {
            tokenizeAllowlistedShizukuCommand(rawCommand)
        } catch (e: IllegalArgumentException) {
            return failedOutcome(-2, e.message ?: "Disallowed shizuku-shell command.", cwdPath, ENGINE_SHIZUKU_SHELL, "DISALLOWED_SHIZUKU_COMMAND")
        }

        val readOnly = shizukuManager?.isReadOnlyShizukuTokens(tokens) ?: isReadOnlyShizukuTokens(tokens)
        if (!readOnly) {
            val ctrl = shizukuManager?.controller ?: shizukuController
            if (ctrl == null || !ctrl.isArmed) {
                return failedOutcome(-2, "Mutating shizuku-shell command rejected: Shizuku actuator is disarmed.", cwdPath, ENGINE_SHIZUKU_SHELL, "SHIZUKU_DISARMED", System.currentTimeMillis() - startedAt)
            }
            if (ctrl.isKeyguardLocked()) {
                return failedOutcome(-2, "Mutating shizuku-shell command rejected while keyguard is locked.", cwdPath, ENGINE_SHIZUKU_SHELL, "USER_UNLOCK_REQUIRED", System.currentTimeMillis() - startedAt)
            }
            ctrl.touchArmedActivity()
        }

        val res = runner(tokens, timeoutMs, readOnly)
        return ShellExecOutcome(
            ok = res.ok, exitCode = res.exitCode, stdout = res.stdout.take(MAX_OUTPUT_BYTES), stderr = res.stderr.take(MAX_OUTPUT_BYTES),
            cwd = cwdPath, engine = ENGINE_SHIZUKU_SHELL, timedOut = res.timedOut, errorCode = res.binderError,
            durationMs = System.currentTimeMillis() - startedAt,
        )
    }

    internal class ConcurrentByteBuffer(private val maxBytes: Int) {
        private val out = ByteArrayOutputStream(minOf(maxBytes, 4096))

        @Synchronized
        fun append(src: ByteArray, offset: Int, length: Int) {
            val allowed = (maxBytes - out.size()).coerceAtLeast(0)
            if (allowed > 0) {
                out.write(src, offset, minOf(length, allowed))
            }
        }

        @Synchronized
        fun snapshot(): ByteArray = out.toByteArray()
    }

    companion object {
        const val ENGINE_POSIX = "posix"
        const val ENGINE_EMBEDDED_TERMUX = "embedded-termux"
        const val ENGINE_SHIZUKU_SHELL = "shizuku-shell"
        const val DEFAULT_SESSION_ID = "default"
        const val DEFAULT_TIMEOUT_MS = 20_000L
        const val MAX_TIMEOUT_MS = 180_000L
        private const val MIN_TIMEOUT_MS = 500L
        const val MAX_OUTPUT_BYTES = 128 * 1024
        internal const val PWD_SENTINEL_PREFIX = "__OSMAT_PWD__:"
        private const val ENV_PWD_FILE = "OSMAT_PWD_FILE"
        private const val PWD_FILE_PREFIX = "osmat-pwd-"
        private const val CMD_SCRIPT_PREFIX = "osmat-cmd-"

        val SHIZUKU_SHELL_BINARIES: Set<String> = setOf(
            "dumpsys",
            "cmd",
            "wm",
            "getprop",
            "ps",
            "df",
            "settings",
            "device_config",
            "uname",
        )

        private val SLEEP_LOOP_REGEX = Regex(
            """\b(?:while|until|for)\b[\s\S]{0,160}\bsleep\b""",
            RegexOption.IGNORE_CASE,
        )
        private val LONG_SLEEP_REGEX = Regex("""\bsleep\s+(\d+)\b""")
        private val MSYS_DRIVE_REGEX = Regex("""^/([a-zA-Z])/(.*)$""")
        private val FORBIDDEN_META_CHARS = charArrayOf('|', '&', ';', '`', '>', '<', '\n', '\r', '\u0000')
        private val WM_READONLY_OPS: Set<String?> = setOf(null, "size", "density")
        private val SETTINGS_READONLY_OPS: Set<String> = setOf("get", "list")
        private val READONLY_DUMPSYS_SERVICES: Set<String> = setOf(
            "activity",
            "battery",
            "display",
            "gfxinfo",
            "meminfo",
            "cpuinfo",
            "power",
            "thermalservice",
            "wifi",
            "connectivity",
            "package",
            "diskstats",
        )
        private val DUMPSYS_MUTATING_ARGS: Set<String> = setOf(
            "set",
            "reset",
            "enable",
            "disable",
            "whitelist",
            "unplug",
        )
        private val processPermits = Semaphore(4, true)
        private val ioDrainPool = ThreadPoolExecutor(
            8, 8, 60L, TimeUnit.SECONDS, LinkedBlockingQueue(),
        ) { r ->
            Thread(r, "osmat-posix-io").apply { isDaemon = true }
        }.apply { allowCoreThreadTimeOut(true) }

        /**
         * Rejects infinite/polling `while ... sleep` loops and excessive `sleep >= 30` calls.
         */
        fun checkNoSleepPolling(command: String): String? {
            if (!command.contains("sleep", ignoreCase = true)) return null
            if (SLEEP_LOOP_REGEX.containsMatchIn(command)) {
                return "Sleep-polling loops (`while/for/until ... sleep`) are forbidden in EmbeddedPosixShell."
            }
            for (m in LONG_SLEEP_REGEX.findAll(command)) {
                val secs = m.groupValues[1].toLongOrNull() ?: continue
                if (secs >= 30L) {
                    return "Blocking `sleep $secs` (>= 30s) is forbidden; use event-driven triggers."
                }
            }
            return null
        }

        internal fun tokenizeAllowlistedShizukuCommand(raw: String): List<String> {
            if (raw.any { it in FORBIDDEN_META_CHARS } || raw.contains("\$(")) {
                throw IllegalArgumentException(
                    "Shell pipelines/metacharacters are forbidden in shizuku-shell mode; pass a single allowlisted command.",
                )
            }
            val tokens = ArrayList<String>(8)
            val current = StringBuilder()
            var quote: Char? = null
            var i = 0
            while (i < raw.length) {
                val ch = raw[i]
                when {
                    quote != null -> {
                        if (ch == '\\' && quote == '"' && i + 1 < raw.length) {
                            current.append(raw[++i])
                        } else if (ch == quote) {
                            quote = null
                        } else {
                            current.append(ch)
                        }
                    }
                    ch == '\'' || ch == '"' -> quote = ch
                    ch.isWhitespace() -> {
                        if (current.isNotEmpty()) {
                            tokens.add(current.toString())
                            current.setLength(0)
                        }
                    }
                    else -> current.append(ch)
                }
                i++
            }
            if (quote != null) throw IllegalArgumentException("Unterminated quote in command.")
            if (current.isNotEmpty()) tokens.add(current.toString())
            require(tokens.isNotEmpty()) { "Empty command." }

            val bin = tokens[0].removePrefix("/system/bin/")
            require('/' !in bin && bin in SHIZUKU_SHELL_BINARIES) {
                "Binary '$bin' is not allowlisted for shizuku-shell. Allowed: ${SHIZUKU_SHELL_BINARIES.joinToString(", ")}"
            }
            tokens[0] = bin
            if (bin == "cmd") {
                val svc = tokens.getOrNull(1).orEmpty()
                require(svc == "package") {
                    "Disallowed `cmd $svc` in shizuku-shell; only `cmd package` queries are allowed."
                }
                val op = tokens.getOrNull(2).orEmpty()
                require(op in ShizukuShellUserService.ALLOWED_CMD_PACKAGE_OPS) {
                    "Disallowed `cmd package $op` in shizuku-shell."
                }
            }
            if (bin == "dumpsys") {
                val service = ShizukuShellUserService.extractDumpsysService(tokens)
                require(service != null && service !in ShizukuShellUserService.SENSITIVE_DUMPSYS_SERVICES) {
                    "Disallowed `dumpsys ${service ?: "<all>"}` in shizuku-shell."
                }
            }
            return tokens
        }

        internal fun isReadOnlyShizukuTokens(tokens: List<String>): Boolean = when (tokens.firstOrNull()) {
            "getprop", "ps", "df", "uname" -> true
            "dumpsys" -> isReadOnlyDumpsysTokens(tokens)
            "wm" -> tokens.size <= 2 && tokens.getOrNull(1) in WM_READONLY_OPS
            "settings" -> tokens.getOrNull(1) in SETTINGS_READONLY_OPS
            "device_config" -> tokens.getOrNull(1) in SETTINGS_READONLY_OPS
            "cmd" -> tokens.getOrNull(1) == "package" && tokens.getOrNull(2) in ShizukuShellUserService.ALLOWED_CMD_PACKAGE_OPS
            else -> false
        }

        private fun isReadOnlyDumpsysTokens(tokens: List<String>): Boolean {
            val service = ShizukuShellUserService.extractDumpsysService(tokens) ?: return false
            if (service !in READONLY_DUMPSYS_SERVICES) return false
            for (i in 1 until tokens.size) {
                val arg = tokens[i].lowercase(Locale.US).trimStart('-')
                if (arg in DUMPSYS_MUTATING_ARGS ||
                    arg.startsWith("force-") ||
                    arg.startsWith("set-") ||
                    arg.startsWith("enable-") ||
                    arg.startsWith("disable-")
                ) {
                    return false
                }
            }
            return true
        }

        internal fun readCwdFromFile(file: File, fallbackDir: File): File? {
            if (!file.isFile) return null
            val line = runCatching { file.readText(Charsets.UTF_8) }.getOrNull()?.substringBefore('\n')?.trimEnd('\r').orEmpty()
            return if (line.isEmpty()) null else resolvePlatformPath(line, fallbackDir)
        }

        internal fun extractAndStripPwdSentinel(rawStdout: String, fallbackDir: File): Pair<String, File> {
            val normalized = if ('\r' in rawStdout) rawStdout.replace("\r\n", "\n") else rawStdout
            val markerIdx = normalized.lastIndexOf(PWD_SENTINEL_PREFIX)
            if (markerIdx < 0) return normalized to fallbackDir

            val lineStart = if (markerIdx > 0 && normalized[markerIdx - 1] == '\n') markerIdx - 1 else markerIdx
            val afterPrefix = normalized.substring(markerIdx + PWD_SENTINEL_PREFIX.length)
            val pwdRaw = afterPrefix.substringBefore('\n').trim()
            val cleaned = normalized.substring(0, lineStart)
            val resolvedFile = resolvePlatformPath(pwdRaw, fallbackDir)
            return cleaned to resolvedFile
        }

        internal fun resolvePlatformPath(pwdRaw: String, fallbackDir: File): File {
            if (pwdRaw.isEmpty()) return fallbackDir
            if (File.separatorChar == '\\') {
                val msys = MSYS_DRIVE_REGEX.matchEntire(pwdRaw)
                if (msys != null) {
                    val drive = msys.groupValues[1].uppercase(Locale.ROOT)
                    val rest = msys.groupValues[2].replace('/', '\\')
                    return File("$drive:\\$rest")
                }
            }
            return File(pwdRaw)
        }

        internal fun resolvePosixShellBinary(): String {
            val androidSh = File("/system/bin/sh")
            if (androidSh.isFile) return androidSh.absolutePath
            val unixSh = File("/bin/sh")
            if (unixSh.isFile) return unixSh.absolutePath

            if (File.separatorChar == '\\') {
                val pathDirs = System.getenv("PATH").orEmpty().split(File.pathSeparatorChar)
                for (dir in pathDirs) {
                    if (dir.isBlank()) continue
                    val gitExe = File(dir, "git.exe")
                    if (gitExe.isFile) {
                        val root = gitExe.parentFile?.parentFile
                        if (root != null) {
                            val binSh = File(root, "bin\\sh.exe")
                            if (binSh.isFile) return binSh.absolutePath
                            val usrSh = File(root, "usr\\bin\\sh.exe")
                            if (usrSh.isFile) return usrSh.absolutePath
                        }
                    }
                    val directSh = File(dir, "sh.exe")
                    if (directSh.isFile) return directSh.absolutePath
                }
                for (fallback in listOf("C:\\Program Files\\Git\\bin\\sh.exe", "D:\\git\\Git\\bin\\sh.exe")) {
                    if (File(fallback).isFile) return fallback
                }
            }
            return "/system/bin/sh"
        }

        private fun drainBoundedAsync(
            stream: InputStream,
            collector: ConcurrentByteBuffer,
            streamName: String = "stdout",
            onOutputDelta: ((stream: String, delta: String) -> Unit)? = null,
        ): Future<*> =
            ioDrainPool.submit {
                val buf = ByteArray(8192)
                val deltaDecoder = onOutputDelta?.let { cb ->
                    StreamingDeltaDecoder(filterPwdSentinel = streamName == "stdout", maxChars = MAX_OUTPUT_BYTES) { delta ->
                        cb(streamName, delta)
                    }
                }
                runCatching {
                    stream.use { input ->
                        while (!Thread.currentThread().isInterrupted) {
                            val read = input.read(buf)
                            if (read < 0) break
                            if (read > 0) {
                                collector.append(buf, 0, read)
                                deltaDecoder?.feed(buf, 0, read)
                            }
                        }
                    }
                    deltaDecoder?.finish()
                }
            }

        internal fun decodeUtf8DeltaChunks(
            chunks: Iterable<ByteArray>,
            filterPwdSentinel: Boolean = true,
            maxChars: Int = MAX_OUTPUT_BYTES,
        ): List<String> {
            val out = ArrayList<String>()
            val dec = StreamingDeltaDecoder(filterPwdSentinel, maxChars) { out.add(it) }
            for (chunk in chunks) dec.feed(chunk, 0, chunk.size)
            dec.finish()
            return out
        }

        internal class StreamingDeltaDecoder(
            private val filterPwdSentinel: Boolean,
            private val maxChars: Int = MAX_OUTPUT_BYTES,
            private val onDelta: (String) -> Unit,
        ) {
            private val decoder: CharsetDecoder = Charsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPLACE)
                .onUnmappableCharacter(CodingErrorAction.REPLACE)
            private val carryBuf = ByteArray(4)
            private var carryLen = 0
            private val pendingLine = StringBuilder()
            private var emittedChars = 0

            fun feed(bytes: ByteArray, offset: Int = 0, length: Int = bytes.size - offset) {
                if (length <= 0 || emittedChars >= maxChars) return
                val inBuf = if (carryLen == 0) ByteBuffer.wrap(bytes, offset, length)
                else ByteBuffer.allocate(carryLen + length).apply {
                    put(carryBuf, 0, carryLen); put(bytes, offset, length); flip()
                }
                carryLen = 0
                val decoded = decodeFromBuffer(inBuf, endOfInput = false)
                if (inBuf.hasRemaining()) {
                    val rem = minOf(inBuf.remaining(), carryBuf.size)
                    inBuf.get(carryBuf, 0, rem)
                    carryLen = rem
                }
                if (decoded.isNotEmpty()) consumeDecoded(decoded, isEof = false)
            }

            fun finish() {
                if (emittedChars >= maxChars) return
                val inBuf = ByteBuffer.wrap(carryBuf, 0, carryLen)
                carryLen = 0
                consumeDecoded(decodeFromBuffer(inBuf, endOfInput = true), isEof = true)
            }

            private fun decodeFromBuffer(inBuf: ByteBuffer, endOfInput: Boolean): String {
                val sb = StringBuilder(inBuf.remaining() + 4)
                val outBuf = CharBuffer.allocate(maxOf(64, inBuf.remaining() + 4))
                while (true) {
                    outBuf.clear()
                    val cr = decoder.decode(inBuf, outBuf, endOfInput)
                    outBuf.flip()
                    if (outBuf.hasRemaining()) sb.append(outBuf)
                    if (!cr.isOverflow) break
                }
                if (endOfInput) {
                    while (true) {
                        outBuf.clear()
                        val cr = decoder.flush(outBuf)
                        outBuf.flip()
                        if (outBuf.hasRemaining()) sb.append(outBuf)
                        if (!cr.isOverflow) break
                    }
                }
                return sb.toString()
            }

            private fun consumeDecoded(text: String, isEof: Boolean) {
                if (!filterPwdSentinel) { emitBounded(text); return }
                if (text.isNotEmpty()) pendingLine.append(text)
                val batch = StringBuilder()
                while (true) {
                    val nlIdx = pendingLine.indexOf('\n')
                    if (nlIdx < 0) break
                    val line = pendingLine.substring(0, nlIdx + 1)
                    pendingLine.delete(0, nlIdx + 1)
                    val sIdx = line.indexOf(PWD_SENTINEL_PREFIX)
                    if (sIdx < 0) batch.append(line) else if (sIdx > 0) batch.append(line, 0, sIdx)
                }
                if (pendingLine.isNotEmpty()) {
                    val sIdx = pendingLine.indexOf(PWD_SENTINEL_PREFIX)
                    if (isEof) {
                        if (sIdx < 0) batch.append(pendingLine) else if (sIdx > 0) batch.append(pendingLine, 0, sIdx)
                        pendingLine.setLength(0)
                    } else if (sIdx >= 0) {
                        if (sIdx > 0) { batch.append(pendingLine, 0, sIdx); pendingLine.delete(0, sIdx) }
                    } else if (!pendingLine.startsWith("__OSMAT_")) {
                        val flushLen = pendingLine.length - trailingSentinelPrefixLen(pendingLine)
                        if (flushLen > 0) { batch.append(pendingLine, 0, flushLen); pendingLine.delete(0, flushLen) }
                    }
                }
                if (batch.isNotEmpty()) emitBounded(batch.toString())
            }

            private fun emitBounded(text: String) {
                if (text.isEmpty() || emittedChars >= maxChars) return
                val remain = maxChars - emittedChars
                val slice = if (text.length > remain) text.take(remain) else text
                if (slice.isNotEmpty()) { emittedChars += slice.length; runCatching { onDelta(slice) } }
            }
        }

        private fun trailingSentinelPrefixLen(buf: CharSequence): Int {
            val maxCheck = minOf(buf.length, PWD_SENTINEL_PREFIX.length - 1)
            for (len in maxCheck downTo 1) {
                val start = buf.length - len
                var ok = true
                for (i in 0 until len) {
                    if (buf[start + i] != PWD_SENTINEL_PREFIX[i]) { ok = false; break }
                }
                if (ok) return len
            }
            return 0
        }
    }
}
