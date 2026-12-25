package dev.tanner.osmat.privilege

import android.content.Context
import android.os.Build
import android.system.Os
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.BufferedInputStream
import java.io.BufferedReader
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.InputStreamReader
import java.nio.charset.StandardCharsets
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.CopyOption
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.nio.file.Paths
import java.nio.file.StandardCopyOption
import java.security.DigestInputStream
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import java.util.zip.ZipInputStream

/**
 * Embedded custom-prefix Termux distribution installer & runtime environment for `dev.tanner.osmat`.
 *
 * Author: Tanner
 *
 * Works with `targetSdk = 28` so Android 10+ W^X restrictions allow native `execve()` inside
 * `/data/data/dev.tanner.osmat/files/usr/bin` without requiring a separate Termux app install.
 * Follows Termux's atomic `usr-staging` -> `SHA256SUMS` verification -> confined `SYMLINKS.txt` ->
 * chmod `0700` -> rename -> `usr` installation protocol.
 */
class EmbeddedTermuxBootstrap(
    val filesRoot: File,
    private val abiName: String = detectDeviceBootstrapAbi(),
    private val requireSha256Sums: Boolean = false,
    private val archiveStreamProvider: (archiveName: String) -> InputStream?,
) {
    constructor(context: Context) : this(
        filesRoot = context.applicationContext.filesDir,
        abiName = detectDeviceBootstrapAbi(),
        requireSha256Sums = true,
        archiveStreamProvider = { archiveName ->
            runCatching { context.applicationContext.assets.open("termux/$archiveName") }.getOrNull()
        },
    )

    val prefixDir: File = File(filesRoot, "usr")
    val stagingDir: File = File(filesRoot, "usr-staging")
    val backupDir: File = File(filesRoot, "usr-backup")
    val homeDir: File = File(filesRoot, "home")
    val tmpDir: File = File(prefixDir, "tmp")
    val expectedArchiveName: String = "bootstrap-$abiName.zip"

    internal var directoryRenamer: (File, File) -> Boolean = File::renameTo
    internal var secondStageRunner: ((File, File, Map<String, String>) -> String?)? = null

    private val installLock = Any()
    private val installingFlag = AtomicBoolean(false)
    private val freshInstallInProgress = AtomicBoolean(false)
    private val secondStageInProgress = AtomicBoolean(false)

    @Volatile
    private var lastErrorMessage: String? = null

    data class BootstrapStatus(
        val ready: Boolean,
        val state: String,
        val abi: String,
        val expectedArchive: String,
        val prefixPath: String,
        val homePath: String,
        val bashPath: String?,
        val lastError: String?,
    ) {
        fun toJson(): JsonObject = buildJsonObject {
            put("ready", ready)
            put("state", state)
            put("status", state.lowercase(Locale.US))
            put("abi", abi)
            put("expectedArchive", expectedArchive)
            put("prefixPath", prefixPath)
            put("homePath", homePath)
            if (bashPath != null) put("bashPath", bashPath)
            if (!lastError.isNullOrBlank()) put("lastError", lastError)
        }
    }

    fun resolveShellBinary(root: File = prefixDir): File? {
        val bash = File(root, "bin/bash")
        if (bash.isFile && bash.canExecute()) return bash
        val sh = File(root, "bin/sh")
        if (sh.isFile && sh.canExecute()) return sh
        return null
    }

    fun isInstalled(): Boolean = resolveShellBinary() != null

    private val bundledArchivePresent: Boolean by lazy(LazyThreadSafetyMode.PUBLICATION) {
        runCatching {
            archiveStreamProvider(expectedArchiveName)?.use { true } ?: false
        }.getOrDefault(false)
    }

    fun hasBundledArchive(): Boolean = bundledArchivePresent

    fun status(): BootstrapStatus {
        val shell = resolveShellBinary()
        val freshInstallActive = freshInstallInProgress.get()
        val pendingSecondStage = shell != null && hasPendingSecondStage()
        if (shell != null && !freshInstallActive && !pendingSecondStage) {
            return BootstrapStatus(
                ready = true,
                state = STATE_READY,
                abi = abiName,
                expectedArchive = expectedArchiveName,
                prefixPath = prefixDir.absolutePath,
                homePath = homeDir.absolutePath,
                bashPath = shell.absolutePath,
                lastError = lastErrorMessage,
            )
        }
        val state = when {
            freshInstallActive || installingFlag.get() || secondStageInProgress.get() -> STATE_INSTALLING
            shell == null && !hasBundledArchive() -> STATE_ARCHIVE_MISSING
            !lastErrorMessage.isNullOrBlank() -> STATE_FAILED
            else -> STATE_NOT_EXTRACTED
        }
        return BootstrapStatus(
            ready = false,
            state = state,
            abi = abiName,
            expectedArchive = expectedArchiveName,
            prefixPath = prefixDir.absolutePath,
            homePath = homeDir.absolutePath,
            bashPath = null,
            lastError = lastErrorMessage,
        )
    }

    /**
     * Non-blocking installer trigger safe for UI / WebView `@JavascriptInterface` threads.
     * Immediately returns `READY`, `BOOTSTRAP_ARCHIVE_MISSING`, or `INSTALLING` (`status = "installing"`).
     */
    fun ensureInstalledAsync(): BootstrapStatus {
        val installed = isInstalled()
        if (!installed && !hasBundledArchive()) return status()
        if (installingFlag.compareAndSet(false, true)) {
            Thread(
                {
                    runCatching { android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_BACKGROUND) }
                    try {
                        ensureInstalled()
                    } finally {
                        installingFlag.set(false)
                    }
                },
                "osmat-termux-bootstrap",
            ).apply {
                isDaemon = true
                priority = Thread.MIN_PRIORITY
                start()
            }
        }
        // A working shell stays available while the worker repairs package scripts.
        if (installed) return status()
        return BootstrapStatus(
            ready = false,
            state = STATE_INSTALLING,
            abi = abiName,
            expectedArchive = expectedArchiveName,
            prefixPath = prefixDir.absolutePath,
            homePath = homeDir.absolutePath,
            bashPath = null,
            lastError = null,
        )
    }

    /**
     * Atomically extracts `assets/termux/bootstrap-<abi>.zip` into `filesRoot/usr` if not yet installed,
     * verifying `SHA256SUMS` and confining all `SYMLINKS.txt` link paths and targets inside staging.
     */
    fun ensureInstalled(): BootstrapStatus = synchronized(installLock) {
        if (!prefixDir.exists() && backupDir.exists()) {
            directoryRenamer(backupDir, prefixDir)
        }
        if (isInstalled()) return@synchronized prepareInstalledPrefix()

        val stream = archiveStreamProvider(expectedArchiveName)
        if (stream == null) {
            lastErrorMessage = "Embedded Termux archive assets/termux/$expectedArchiveName is not bundled in this APK. Build via apps/android-edge/scripts/build-osmat-termux-bootstrap.sh."
            return@synchronized status()
        }

        val sha256SumsRaw = runCatching {
            archiveStreamProvider(SHA256SUMS_FILE)?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }
        }.getOrNull()
        val expectedSha256: String? = if (sha256SumsRaw != null) {
            parseExpectedSha256(sha256SumsRaw, expectedArchiveName) ?: run {
                runCatching { stream.close() }
                lastErrorMessage = "SHA256SUMS does not contain a valid SHA-256 digest for $expectedArchiveName."
                return@synchronized status()
            }
        } else if (requireSha256Sums) {
            runCatching { stream.close() }
            lastErrorMessage = "Mandatory assets/termux/SHA256SUMS is missing for $expectedArchiveName."
            return@synchronized status()
        } else {
            null
        }

        freshInstallInProgress.set(true)
        try {
            if (stagingDir.exists()) stagingDir.deleteRecursively()
            if (backupDir.exists()) backupDir.deleteRecursively()
            stagingDir.mkdirs()

            val symlinks = ArrayList<Pair<String, String>>()
            val createdDirs = HashSet<String>(512)
            val stagingCanonical = stagingDir.canonicalFile
            val stagingPath = stagingCanonical.toPath().normalize()
            createdDirs.add(stagingCanonical.path)
            val digest = MessageDigest.getInstance("SHA-256")
            val buffer = ByteArray(64 * 1024)

            DigestInputStream(BufferedInputStream(stream, 64 * 1024), digest).use { dis ->
                val zis = ZipInputStream(dis)
                while (true) {
                    val entry = zis.nextEntry ?: break
                    val name = entry.name.replace('\\', '/').trimStart('/')
                    if (name.isEmpty()) {
                        zis.closeEntry()
                        continue
                    }
                    if (name == "SYMLINKS.txt") {
                        val reader = BufferedReader(InputStreamReader(zis, StandardCharsets.UTF_8))
                        while (true) {
                            val line = reader.readLine() ?: break
                            val parts = line.split("←")
                            if (parts.size == 2) {
                                val target = parts[0].trim()
                                val linkRel = parts[1].trim().removePrefix("./").trimStart('/')
                                if (target.isNotEmpty() && linkRel.isNotEmpty()) {
                                    symlinks.add(target to linkRel)
                                }
                            }
                        }
                        zis.closeEntry()
                        continue
                    }

                    // Pure in-memory path normalization avoids 15,000+ realpath()/lstat() syscalls during extraction
                    val targetPath = stagingPath.resolve(name).normalize()
                    if (!targetPath.startsWith(stagingPath)) {
                        throw SecurityException("Zip-Slip blocked in Termux bootstrap entry: $name")
                    }
                    val targetFile = targetPath.toFile()

                    if (entry.isDirectory) {
                        if (createdDirs.add(targetFile.path)) targetFile.mkdirs()
                    } else {
                        val parent = targetFile.parentFile
                        if (parent != null && createdDirs.add(parent.path)) parent.mkdirs()
                        FileOutputStream(targetFile).use { fos ->
                            while (true) {
                                val read = zis.read(buffer)
                                if (read <= 0) break
                                fos.write(buffer, 0, read)
                            }
                        }
                        if (isExecutableBootstrapPath(name)) {
                            applyExecutablePermissions(targetFile)
                        }
                    }
                    zis.closeEntry()
                }
                while (dis.read(buffer) > 0) {
                    // Drain ZIP central directory / trailer bytes through SHA-256 digest.
                }
            }

            if (expectedSha256 != null) {
                val actualHex = digest.digest().joinToString("") { "%02x".format(it) }
                val okHash = MessageDigest.isEqual(
                    expectedSha256.lowercase(Locale.US).toByteArray(StandardCharsets.UTF_8),
                    actualHex.toByteArray(StandardCharsets.UTF_8),
                )
                if (!okHash) {
                    throw SecurityException("SHA-256 mismatch for $expectedArchiveName (expected $expectedSha256, got $actualHex)")
                }
            }

            val createdSymlinkPaths = HashSet<java.nio.file.Path>(symlinks.size * 2)
            for ((target, linkRel) in symlinks) {
                validateConfinedSymlink(stagingPath, target, linkRel)
                val linkPath = stagingPath.resolve(linkRel).normalize()
                val parentFile = linkPath.parent?.toFile()
                    ?: throw SecurityException("Missing parent directory for Termux symlink: $linkRel")
                verifyNoSymlinkAncestors(stagingPath, linkPath, createdSymlinkPaths)
                parentFile.mkdirs()
                verifyConfinedSymlinkParent(stagingPath, stagingCanonical, linkPath, createdSymlinkPaths)
                Files.deleteIfExists(linkPath)
                createPosixSymlink(target, linkPath.toFile(), stagingCanonical)
                createdSymlinkPaths.add(linkPath)
            }

            repairPackageScripts(stagingDir)
            if (resolveShellBinary(stagingDir) == null) {
                runCatching { stagingDir.deleteRecursively() }
                lastErrorMessage =
                    "Extracted $expectedArchiveName ($abiName) into ${prefixDir.absolutePath} without an executable bin/bash or bin/sh."
            } else {
                swapStagingIntoPrefix()
                ensureHomeAndTmp()
                lastErrorMessage = runSecondStageIfPresent()
            }
        } catch (e: Exception) {
            if (!prefixDir.exists() && backupDir.exists()) {
                runCatching { directoryRenamer(backupDir, prefixDir) }
            }
            runCatching { stagingDir.deleteRecursively() }
            lastErrorMessage = "Termux bootstrap extraction failed: ${e.message ?: e::class.java.simpleName}"
        } finally {
            freshInstallInProgress.set(false)
        }
        return@synchronized status()
    }

    private fun swapStagingIntoPrefix() {
        var movedPrefixToBackup = false
        if (prefixDir.exists()) {
            if (!directoryRenamer(prefixDir, backupDir)) {
                throw IllegalStateException(
                    "Failed to back up ${prefixDir.absolutePath} -> ${backupDir.absolutePath}",
                )
            }
            movedPrefixToBackup = true
        }
        if (!directoryRenamer(stagingDir, prefixDir)) {
            if (movedPrefixToBackup && backupDir.exists() && !prefixDir.exists()) {
                runCatching { directoryRenamer(backupDir, prefixDir) }
            }
            throw IllegalStateException(
                "Failed to atomically move ${stagingDir.absolutePath} -> ${prefixDir.absolutePath}",
            )
        }
        if (movedPrefixToBackup && backupDir.exists()) {
            runCatching { backupDir.deleteRecursively() }
        }
    }

    private fun prepareInstalledPrefix(): BootstrapStatus {
        ensureHomeAndTmp()
        val scriptError = try {
            repairPackageScripts(prefixDir)
            null
        } catch (e: IOException) {
            "Termux package script update failed: ${e.message}"
        }
        if (scriptError != null) {
            lastErrorMessage = scriptError
            return status()
        }
        secondStageInProgress.set(true)
        try {
            lastErrorMessage = runSecondStageIfPresent()
        } finally {
            secondStageInProgress.set(false)
        }
        return status()
    }

    // termux-tools can ship the stock app paths even when the binaries use our prefix.
    private fun repairPackageScripts(root: File) {
        val bin = File(root.canonicalFile, "bin")
        val canonicalFilesRoot = filesRoot.canonicalFile
        val cacheDir = File(canonicalFilesRoot.parentFile ?: canonicalFilesRoot, "cache")
        for (name in listOf("pkg", "termux-change-repo")) {
            val script = File(bin, name)
            if (!script.isFile || script.canonicalFile != script) continue
            val text = script.readText(StandardCharsets.UTF_8)
            if (!text.startsWith("#!")) continue
            val updated = rewriteStockTermuxPaths(text, prefixDir.absolutePath, cacheDir.absolutePath)
            if (updated == text) continue
            val temp = File.createTempFile(name, ".tmp", bin)
            try {
                temp.writeText(updated, StandardCharsets.UTF_8)
                applyExecutablePermissions(temp)
                moveWithAtomicFallback(temp.toPath(), script.toPath())
            } finally {
                temp.delete()
            }
        }
    }

    fun buildEnvironment(existingPath: String? = System.getenv("PATH")): Map<String, String> {
        val binDir = File(prefixDir, "bin").absolutePath
        val appletsDir = File(prefixDir, "bin/applets").absolutePath
        val libDir = File(prefixDir, "lib").absolutePath
        val path = buildString {
            append(binDir)
            append(File.pathSeparator)
            append(appletsDir)
            if (!existingPath.isNullOrBlank()) {
                append(File.pathSeparator)
                append(existingPath)
            }
        }
        val env = linkedMapOf(
            "PREFIX" to prefixDir.absolutePath,
            "HOME" to homeDir.absolutePath,
            "TMPDIR" to tmpDir.absolutePath,
            "PATH" to path,
            "LD_LIBRARY_PATH" to libDir,
            "TERM" to "xterm-256color",
            "COLORTERM" to "truecolor",
            "LANG" to "en_US.UTF-8",
            "TERMUX_APP_PACKAGE_NAME" to OSMAT_PACKAGE_NAME,
            "TERMUX_IS_EMBEDDED" to "1",
        )
        val ldPreloadLib = listOf(
            File(prefixDir, "lib/libtermux-exec-ld-preload.so"),
            File(prefixDir, "lib/libtermux-exec.so"),
        ).firstOrNull { it.isFile }
        if (ldPreloadLib != null) {
            env["LD_PRELOAD"] = ldPreloadLib.absolutePath
        }
        return env
    }

    private fun isSecondStageHostSupported(): Boolean =
        secondStageRunner != null || (File.separatorChar == '/' && File("/system/bin/sh").exists())

    private fun hasPendingSecondStage(root: File = prefixDir): Boolean =
        isSecondStageHostSupported() &&
            File(root, SECOND_STAGE_REL_PATH).isFile &&
            !File(root, SECOND_STAGE_LOCK_REL_PATH).exists()

    private fun runSecondStageIfPresent(): String? {
        val secondStage = File(prefixDir, SECOND_STAGE_REL_PATH)
        val lockFile = File(prefixDir, SECOND_STAGE_LOCK_REL_PATH)
        if (!secondStage.isFile || lockFile.exists()) return null
        if (!isSecondStageHostSupported()) return null
        applyExecutablePermissions(secondStage)
        val bash = resolveShellBinary()
            ?: return "Termux second-stage setup failed: executable bash/sh not found in ${prefixDir.absolutePath}."
        val env = buildEnvironment()
        val runner = secondStageRunner
        val runnerError = if (runner != null) {
            try {
                runner(bash, secondStage, env)
            } catch (e: Exception) {
                "Termux second-stage setup failed: ${e.message ?: e::class.java.simpleName}"
            }
        } else {
            runSecondStageProcess(bash, secondStage, env)
        }
        if (runnerError != null) return runnerError
        if (!lockFile.exists()) {
            return "Termux second-stage setup exited without creating ${lockFile.name}."
        }
        return null
    }

    internal fun runSecondStageProcess(
        bash: File,
        secondStage: File,
        env: Map<String, String>,
        timeoutSeconds: Long = SECOND_STAGE_TIMEOUT_SECONDS,
    ): String? = try {
        val pb = ProcessBuilder(bash.absolutePath, secondStage.absolutePath)
        pb.directory(homeDir)
        pb.redirectErrorStream(true)
        val devNull = File("/dev/null")
        if (devNull.exists()) pb.redirectOutput(devNull)
        pb.environment().putAll(env)
        val proc = pb.start()
        if (!devNull.exists()) {
            runCatching { proc.inputStream.use { it.readBytes() } }
        }
        val finished = proc.waitFor(timeoutSeconds, java.util.concurrent.TimeUnit.SECONDS)
        if (!finished) {
            proc.destroyForcibly()
            "Termux second-stage setup timed out after ${timeoutSeconds}s."
        } else {
            val exitCode = proc.exitValue()
            if (exitCode != 0) "Termux second-stage setup failed with exit code $exitCode." else null
        }
    } catch (e: Exception) {
        "Termux second-stage setup failed: ${e.message ?: e::class.java.simpleName}"
    }

    private fun ensureHomeAndTmp() {
        runCatching {
            homeDir.mkdirs()
            tmpDir.mkdirs()
            applyExecutablePermissions(prefixDir)
            applyExecutablePermissions(homeDir)
            applyExecutablePermissions(tmpDir)
        }
    }

    private fun isInsideDir(rootCanonical: File, candidate: File): Boolean =
        isInsideDirStatic(rootCanonical, candidate)

    private fun isExecutableBootstrapPath(relPath: String): Boolean =
        relPath.startsWith("bin/") ||
            relPath.startsWith("libexec/") ||
            relPath.startsWith("lib/apt/apt-helper") ||
            relPath.startsWith("lib/apt/methods/") ||
            relPath.startsWith("lib/node_modules/.bin/") ||
            relPath == SECOND_STAGE_REL_PATH ||
            (relPath.startsWith("var/lib/dpkg/info/") &&
                (relPath.endsWith(".postinst") || relPath.endsWith(".preinst") ||
                    relPath.endsWith(".prerm") || relPath.endsWith(".postrm")))

    private fun isAndroidOsAvailable(): Boolean = runCatching { Os.getpid() }.getOrDefault(0) > 0

    private fun applyExecutablePermissions(file: File) {
        val ok = isAndroidOsAvailable() && runCatching {
            Os.chmod(file.absolutePath, 0b111_000_000)
            file.canExecute()
        }.getOrDefault(false)
        if (!ok) {
            file.setReadable(true, true)
            file.setWritable(true, true)
            file.setExecutable(true, true)
        }
    }

    private fun createPosixSymlink(target: String, linkFile: File, stagingCanonical: File) {
        val linkPath = linkFile.toPath()
        val androidOk = isAndroidOsAvailable() && runCatching {
            Os.symlink(target, linkFile.absolutePath)
            Files.exists(linkPath, LinkOption.NOFOLLOW_LINKS)
        }.getOrDefault(false)
        if (androidOk) return

        val nioOk = runCatching {
            Files.createSymbolicLink(linkPath, Paths.get(target))
            Files.exists(linkPath, LinkOption.NOFOLLOW_LINKS)
        }.getOrDefault(false)
        if (nioOk) return

        val resolvedTarget = if (target.startsWith("$EXPECTED_TERMUX_PREFIX/")) {
            File(stagingCanonical, target.removePrefix("$EXPECTED_TERMUX_PREFIX/")).canonicalFile
        } else {
            File(linkFile.parentFile, target).canonicalFile
        }
        if (isInsideDir(stagingCanonical, resolvedTarget) && resolvedTarget.isFile) {
            resolvedTarget.copyTo(linkFile, overwrite = true)
            applyExecutablePermissions(linkFile)
        }
    }

    companion object {
        const val OSMAT_PACKAGE_NAME = "dev.tanner.osmat"
        const val EXPECTED_TERMUX_PREFIX = "/data/data/dev.tanner.osmat/files/usr"
        const val SHA256SUMS_FILE = "SHA256SUMS"
        const val STATE_READY = "READY"
        const val STATE_INSTALLING = "INSTALLING"
        const val STATE_NOT_EXTRACTED = "NOT_EXTRACTED"
        const val STATE_ARCHIVE_MISSING = "BOOTSTRAP_ARCHIVE_MISSING"
        const val STATE_FAILED = "FAILED"

        private const val SECOND_STAGE_REL_PATH = "etc/termux/termux-bootstrap/second-stage/termux-bootstrap-second-stage.sh"
        private const val SECOND_STAGE_LOCK_REL_PATH = "$SECOND_STAGE_REL_PATH.lock"
        private const val SECOND_STAGE_TIMEOUT_SECONDS = 90L
        private const val STOCK_TERMUX_USR_PREFIX = "/data/data/com.termux/files/usr/"
        private const val STOCK_TERMUX_CACHE_PREFIX = "/data/data/com.termux/cache/"
        private val SHA256_HEX_REGEX = Regex("^[0-9a-fA-F]{64}$")

        internal fun moveWithAtomicFallback(
            source: Path,
            target: Path,
            mover: (Path, Path, Array<out CopyOption>) -> Path = { s, t, opts -> Files.move(s, t, *opts) },
        ) {
            try {
                mover(source, target, arrayOf(StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING))
            } catch (_: AtomicMoveNotSupportedException) {
                mover(source, target, arrayOf(StandardCopyOption.REPLACE_EXISTING))
            }
        }

        internal fun rewriteStockTermuxPaths(text: String, prefixRoot: String, cacheRoot: String): String {
            if (!text.contains(STOCK_TERMUX_USR_PREFIX) && !text.contains(STOCK_TERMUX_CACHE_PREFIX)) return text
            val usrRepl = "$prefixRoot/"
            val cacheRepl = "$cacheRoot/"
            val out = StringBuilder(text.length + 64)
            var idx = 0
            var lineIndex = 0
            while (idx < text.length) {
                val nl = text.indexOf('\n', idx)
                val lineEnd = if (nl >= 0) nl + 1 else text.length
                val line = text.substring(idx, lineEnd)
                if (lineIndex == 0 && line.startsWith("#!")) {
                    out.append(line.replace(STOCK_TERMUX_USR_PREFIX, usrRepl).replace(STOCK_TERMUX_CACHE_PREFIX, cacheRepl))
                } else {
                    rewriteLine(line, usrRepl, cacheRepl, out)
                }
                idx = lineEnd
                lineIndex++
            }
            return out.toString()
        }

        private fun rewriteLine(line: String, usrRepl: String, cacheRepl: String, out: StringBuilder) {
            var quote = '\u0000'
            var escaped = false
            var i = 0
            while (i < line.length) {
                if (!escaped) {
                    val stockPrefix = when {
                        line.startsWith(STOCK_TERMUX_USR_PREFIX, i) -> STOCK_TERMUX_USR_PREFIX
                        line.startsWith(STOCK_TERMUX_CACHE_PREFIX, i) -> STOCK_TERMUX_CACHE_PREFIX
                        else -> null
                    }
                    if (stockPrefix != null) {
                        val repl = if (stockPrefix == STOCK_TERMUX_USR_PREFIX) usrRepl else cacheRepl
                        val escapeBackslash = !isWindowsStylePath(repl)
                        val afterPrefix = i + stockPrefix.length
                        when {
                            quote == '\'' -> {
                                out.append(repl.replace("'", "'\\''"))
                                i = afterPrefix
                            }
                            quote == '"' -> {
                                out.append(escapeForDoubleQuotes(repl, escapeBackslash))
                                i = afterPrefix
                            }
                            !needsShellQuoting(repl, escapeBackslash) -> {
                                out.append(repl)
                                i = afterPrefix
                            }
                            else -> {
                                var end = afterPrefix
                                while (end < line.length && !isUnquotedTokenBoundary(line[end])) end++
                                out.append('"')
                                out.append(escapeForDoubleQuotes(repl, escapeBackslash))
                                out.append(line, afterPrefix, end)
                                out.append('"')
                                i = end
                            }
                        }
                        continue
                    }
                }
                val ch = line[i]
                out.append(ch)
                if (escaped) {
                    escaped = false
                } else if (ch == '\\' && quote != '\'') {
                    escaped = true
                } else if (quote == '\u0000' && (ch == '\'' || ch == '"')) {
                    quote = ch
                } else if (quote == ch) {
                    quote = '\u0000'
                }
                i++
            }
        }

        private fun isWindowsStylePath(path: String): Boolean =
            File.separatorChar == '\\' ||
                (path.length >= 3 && path[0].isLetter() && path[1] == ':' && path[2] == '\\')

        private fun needsShellQuoting(path: String, checkBackslash: Boolean = true): Boolean =
            path.any {
                it.isWhitespace() ||
                    it in "\"'$`|&;<>()?*[]#~!" ||
                    (checkBackslash && it == '\\')
            }

        private fun escapeForDoubleQuotes(value: String, escapeBackslash: Boolean = true): String =
            buildString(value.length) {
                for (ch in value) {
                    if ((escapeBackslash && ch == '\\') || ch == '"' || ch == '$' || ch == '`') append('\\')
                    append(ch)
                }
            }

        private fun isUnquotedTokenBoundary(ch: Char): Boolean =
            ch.isWhitespace() || ch in ":;|&<>()\"'`}"

        internal fun parseExpectedSha256(sha256SumsText: String, archiveName: String): String? {
            for (rawLine in sha256SumsText.lineSequence()) {
                val line = rawLine.trim()
                if (line.isEmpty() || line.startsWith("#")) continue
                val parts = line.split(Regex("\\s+"), limit = 2)
                if (parts.size != 2) continue
                val hash = parts[0].trim()
                val fileToken = parts[1].trim().removePrefix("*").substringAfterLast('/')
                if (fileToken == archiveName && SHA256_HEX_REGEX.matches(hash)) {
                    return hash.lowercase(Locale.US)
                }
            }
            return null
        }

        private fun isInsideDirStatic(rootCanonical: File, candidate: File): Boolean {
            val rootPath = rootCanonical.path
            val candPath = candidate.path
            return candPath == rootPath || candPath.startsWith(rootPath + File.separator)
        }

        internal fun verifyNoSymlinkAncestors(
            stagingPath: java.nio.file.Path,
            linkPath: java.nio.file.Path,
            priorSymlinks: Set<java.nio.file.Path> = emptySet(),
        ) {
            if (!linkPath.startsWith(stagingPath) || linkPath == stagingPath) {
                throw SecurityException("Symlink path escapes Termux staging dir: $linkPath")
            }
            val parentPath = linkPath.parent
                ?: throw SecurityException("Symlink parent missing: $linkPath")
            var cur: java.nio.file.Path? = parentPath
            while (cur != null && cur != stagingPath) {
                if (!cur.startsWith(stagingPath)) {
                    throw SecurityException("Symlink ancestor escapes Termux staging dir: $cur")
                }
                if (cur in priorSymlinks || Files.isSymbolicLink(cur)) {
                    throw SecurityException("Multi-hop symlink parent traversal blocked at: $cur")
                }
                cur = cur.parent
            }
        }

        internal fun verifyConfinedSymlinkParent(
            stagingPath: java.nio.file.Path,
            stagingCanonical: File,
            linkPath: java.nio.file.Path,
            priorSymlinks: Set<java.nio.file.Path> = emptySet(),
        ) {
            verifyNoSymlinkAncestors(stagingPath, linkPath, priorSymlinks)
            val parentCanonical = linkPath.parent.toFile().canonicalFile
            if (!isInsideDirStatic(stagingCanonical, parentCanonical)) {
                throw SecurityException("Symlink parent canonical path escapes Termux staging dir: $parentCanonical")
            }
        }

        internal fun validateConfinedSymlink(
            stagingPath: java.nio.file.Path,
            target: String,
            linkRel: String,
        ) {
            if ('\u0000' in target || '\u0000' in linkRel || '\\' in target || '\\' in linkRel) {
                throw SecurityException("Illegal characters in Termux symlink entry: $target <- $linkRel")
            }
            if (target.length >= 2 && target[1] == ':') {
                throw SecurityException("Drive-qualified symlink target forbidden: $target")
            }
            val linkPath = stagingPath.resolve(linkRel).normalize()
            if (!linkPath.startsWith(stagingPath) || linkPath == stagingPath) {
                throw SecurityException("Symlink path escapes Termux staging dir: $linkRel")
            }
            val resolvedTarget = when {
                target.startsWith("$EXPECTED_TERMUX_PREFIX/") -> {
                    val rel = target.removePrefix("$EXPECTED_TERMUX_PREFIX/")
                    stagingPath.resolve(rel).normalize()
                }
                target.startsWith("/") -> {
                    throw SecurityException("Absolute symlink target outside Termux prefix forbidden: $target")
                }
                else -> {
                    linkPath.parent.resolve(target).normalize()
                }
            }
            if (!resolvedTarget.startsWith(stagingPath) || resolvedTarget == stagingPath) {
                throw SecurityException("Symlink target escapes Termux staging dir: $target <- $linkRel")
            }
        }

        fun detectDeviceBootstrapAbi(): String {
            val abis = runCatching { Build.SUPPORTED_ABIS?.toList().orEmpty() }.getOrDefault(emptyList())
            val primary = abis.firstOrNull().orEmpty().lowercase()
            return when {
                primary.contains("arm64") || primary.contains("aarch64") -> "aarch64"
                primary.contains("x86_64") -> "x86_64"
                primary.contains("armeabi") -> "arm"
                primary.contains("x86") -> "i686"
                else -> "aarch64"
            }
        }
    }
}
