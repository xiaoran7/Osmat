package dev.tanner.osmat

import dev.tanner.osmat.keepalive.AndroidRunRegistry
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.privilege.EmbeddedTermuxBootstrap
import dev.tanner.osmat.privilege.ProcessTreeReaper
import dev.tanner.osmat.privilege.ShizukuBinderManager
import dev.tanner.osmat.privilege.ShizukuController
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.concurrent.atomic.AtomicReference
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

/**
 * Canonical JVM unit suite for [EmbeddedTermuxBootstrap] and [EmbeddedPosixShell]:
 * archive extraction, SHA256SUMS verification, Zip-Slip & symlink confinement,
 * persistent POSIX shell execution, background subshell FD safety, and `shizuku-shell` guards.
 *
 * Author: Tanner
 */
class EmbeddedTermuxAndPosixShellTest {

    private fun buildZip(entries: Map<String, String>): ByteArray {
        val out = ByteArrayOutputStream()
        ZipOutputStream(out).use { zos ->
            for ((name, content) in entries) {
                zos.putNextEntry(ZipEntry(name))
                zos.write(content.toByteArray(StandardCharsets.UTF_8))
                zos.closeEntry()
            }
        }
        return out.toByteArray()
    }

    @Test
    fun bootstrap_reportsArchiveMissingExtractsAtomicallySetsEnvAndBlocksZipSlip() {
        val tempRoot = Files.createTempDirectory("osmat-termux-bootstrap-test-").toFile()
        try {
            // 1. Missing archive -> honest BOOTSTRAP_ARCHIVE_MISSING
            val missing = EmbeddedTermuxBootstrap(
                filesRoot = File(tempRoot, "missing"),
                abiName = "aarch64",
                archiveStreamProvider = { null },
            )
            val missingStatus = missing.ensureInstalled()
            assertFalse(missingStatus.ready)
            assertEquals(EmbeddedTermuxBootstrap.STATE_ARCHIVE_MISSING, missingStatus.state)
            assertNull(missingStatus.bashPath)

            // 2. Valid synthetic bootstrap zip with bin/bash + SYMLINKS.txt
            val zipBytes = buildZip(
                mapOf(
                    "bin/bash" to "#!/bin/sh\necho osmat-embedded-termux\n",
                    "lib/libandroid-support.so" to "ELF-STUB",
                    "SYMLINKS.txt" to "bash←bin/sh\n",
                ),
            )
            val okRoot = File(tempRoot, "ok")
            val installer = EmbeddedTermuxBootstrap(
                filesRoot = okRoot,
                abiName = "aarch64",
                archiveStreamProvider = { name ->
                    if (name == "bootstrap-aarch64.zip") ByteArrayInputStream(zipBytes) else null
                },
            )
            val ready = installer.ensureInstalled()
            assertTrue("Expected READY, got ${ready.state}: ${ready.lastError}", ready.ready)
            assertEquals(EmbeddedTermuxBootstrap.STATE_READY, ready.state)
            assertNotNull(ready.bashPath)
            assertTrue(File(okRoot, "usr/bin/bash").isFile)
            assertTrue(File(okRoot, "home").isDirectory)
            assertTrue(File(okRoot, "usr/tmp").isDirectory)

            val env = installer.buildEnvironment("/system/bin")
            assertEquals(File(okRoot, "usr").absolutePath, env["PREFIX"])
            assertEquals(File(okRoot, "home").absolutePath, env["HOME"])
            assertTrue(env["PATH"].orEmpty().startsWith(File(okRoot, "usr/bin").absolutePath))
            assertEquals(File(okRoot, "usr/lib").absolutePath, env["LD_LIBRARY_PATH"])
            assertEquals("dev.tanner.osmat", env["TERMUX_APP_PACKAGE_NAME"])

            // 3. Zip-Slip attack entry must fail cleanly without writing outside root
            val evilZip = buildZip(mapOf("../../evil.sh" to "pwn"))
            val evilInstaller = EmbeddedTermuxBootstrap(
                filesRoot = File(tempRoot, "evil"),
                abiName = "aarch64",
                archiveStreamProvider = { ByteArrayInputStream(evilZip) },
            )
            val failed = evilInstaller.ensureInstalled()
            assertFalse(failed.ready)
            assertEquals(EmbeddedTermuxBootstrap.STATE_FAILED, failed.state)
            assertFalse(File(tempRoot, "evil.sh").exists())
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun bootstrapRepairsPackageScriptsOnExtractionAndUpgradeWithoutReinstalling() {
        val root = Files.createTempDirectory("osmat-pkg-").toFile()
        try {
            val files = File(root, "files")
            val legacy = "#!/bin/sh\nsource /data/data/com.termux/files/usr/bin/termux-setup-package-manager\n" +
                "cache=/data/data/com.termux/cache/apt/archives\n"
            val zip = buildZip(mapOf("bin/bash" to "#!/bin/sh\n", "bin/pkg" to legacy, "bin/termux-change-repo" to legacy))
            val installer = EmbeddedTermuxBootstrap(files, "aarch64") { name ->
                if (name.endsWith(".zip")) ByteArrayInputStream(zip) else null
            }
            assertTrue(installer.ensureInstalled().ready)
            val pkg = File(files, "usr/bin/pkg")
            val fixed = pkg.readText()
            assertTrue(fixed.contains(File(files, "usr").absolutePath + "/bin/termux-setup-package-manager"))
            assertTrue(fixed.contains(File(root, "cache").absolutePath + "/apt/archives"))
            assertEquals(fixed, File(files, "usr/bin/termux-change-repo").readText())

            pkg.writeText(legacy + "# local edit\n")
            val upgrade = EmbeddedTermuxBootstrap(files, "aarch64") { error("Must preserve installed prefix") }
            assertTrue(upgrade.ensureInstalledAsync().ready)
            val deadline = System.nanoTime() + 5_000_000_000L
            while (pkg.readText() != fixed + "# local edit\n" && System.nanoTime() < deadline) {
                Thread.sleep(10)
            }
            assertEquals(fixed + "# local edit\n", pkg.readText())
            assertTrue(pkg.canExecute())
            val custom = "#!/bin/sh\necho custom\n"
            pkg.writeText(custom)
            upgrade.ensureInstalled()
            assertEquals(custom, pkg.readText())
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun bootstrap_confinesSymlinksAndBlocksSingleAndMultiHopEscapes() {
        val tempRoot = Files.createTempDirectory("osmat-confined-sym-").toFile()
        try {
            // 1. Unit-level symlink path confinement inside PREFIX
            val prefix = File(tempRoot, "usr").apply { mkdirs() }.toPath()
            assertNotNull(EmbeddedTermuxBootstrap.validateConfinedSymlink(prefix, "../../bin/git", "./libexec/git-core/git-pull"))
            assertNotNull(EmbeddedTermuxBootstrap.validateConfinedSymlink(prefix, "dash", "./bin/sh"))
            assertTrue(runCatching { EmbeddedTermuxBootstrap.validateConfinedSymlink(prefix, "/etc/passwd", "./bin/evil") }.exceptionOrNull() is SecurityException)
            assertTrue(runCatching { EmbeddedTermuxBootstrap.validateConfinedSymlink(prefix, "../../../../escape", "./bin/evil") }.exceptionOrNull() is SecurityException)
            assertTrue(runCatching { EmbeddedTermuxBootstrap.validateConfinedSymlink(prefix, "bash", "../escape") }.exceptionOrNull() is SecurityException)

            // 2. Direct escaping symlink inside SYMLINKS.txt
            val escapingZip = buildZip(
                mapOf("bin/bash" to "#!/bin/sh\n", "SYMLINKS.txt" to "../../../etc/passwd←bin/leak\n"),
            )
            val escapeInstaller = EmbeddedTermuxBootstrap(
                filesRoot = File(tempRoot, "termux-escape-sym"),
                abiName = "aarch64",
            ) { name -> if (name == "bootstrap-aarch64.zip") ByteArrayInputStream(escapingZip) else null }
            assertEquals(EmbeddedTermuxBootstrap.STATE_FAILED, escapeInstaller.ensureInstalled().state)

            // 3. Multi-hop symlink parent traversal (hop 1: a/b/hop_link -> .., hop 2: a/b/hop_link/escape -> ../../outside)
            val hopZip = buildZip(
                mapOf(
                    "bin/bash" to "#!/bin/sh\n",
                    "a/b/ok.txt" to "ok",
                    "SYMLINKS.txt" to "..←a/b/hop_link\n../../outside←a/b/hop_link/escape\n",
                ),
            )
            val hopBootstrap = EmbeddedTermuxBootstrap(
                filesRoot = File(tempRoot, "termux-hop"),
                abiName = "aarch64",
            ) { name -> if (name == "bootstrap-aarch64.zip") ByteArrayInputStream(hopZip) else null }
            assertEquals(EmbeddedTermuxBootstrap.STATE_FAILED, hopBootstrap.ensureInstalled().state)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun bootstrap_enforcesSha256SumsWhenRequired() {
        val tempRoot = Files.createTempDirectory("osmat-termux-sha-").toFile()
        try {
            val goodZip = buildZip(mapOf("bin/bash" to "#!/bin/sh\necho ok\n", "SYMLINKS.txt" to "bash←bin/sh\n"))
            val goodSha = MessageDigest.getInstance("SHA-256").digest(goodZip).joinToString("") { "%02x".format(it) }

            val missingSha = EmbeddedTermuxBootstrap(
                filesRoot = File(tempRoot, "termux-no-sha"),
                abiName = "aarch64",
                requireSha256Sums = true,
            ) { name -> if (name == "bootstrap-aarch64.zip") ByteArrayInputStream(goodZip) else null }
            assertEquals(EmbeddedTermuxBootstrap.STATE_FAILED, missingSha.ensureInstalled().state)

            val badSha = EmbeddedTermuxBootstrap(
                filesRoot = File(tempRoot, "termux-bad-sha"),
                abiName = "aarch64",
                requireSha256Sums = true,
            ) { name ->
                when (name) {
                    "bootstrap-aarch64.zip" -> ByteArrayInputStream(goodZip)
                    "SHA256SUMS" -> ByteArrayInputStream("${"0".repeat(64)}  bootstrap-aarch64.zip\n".toByteArray())
                    else -> null
                }
            }
            assertEquals(EmbeddedTermuxBootstrap.STATE_FAILED, badSha.ensureInstalled().state)

            val okSha = EmbeddedTermuxBootstrap(
                filesRoot = File(tempRoot, "termux-ok-sha"),
                abiName = "aarch64",
                requireSha256Sums = true,
            ) { name ->
                when (name) {
                    "bootstrap-aarch64.zip" -> ByteArrayInputStream(goodZip)
                    "SHA256SUMS" -> ByteArrayInputStream("$goodSha  bootstrap-aarch64.zip\n".toByteArray())
                    else -> null
                }
            }
            assertEquals(EmbeddedTermuxBootstrap.STATE_READY, okSha.ensureInstalled().state)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun posixShell_persistsCwdPreservesExitCodeBlocksSleepPollingAndSurvivesBackgroundSubshells() = runTest {
        val tempRoot = Files.createTempDirectory("osmat-posix-test-").toFile()
        try {
            val shell = EmbeddedPosixShell(workspaceRoot = tempRoot)

            val step1 = shell.execute("mkdir -p alpha/beta && cd alpha/beta && printf 'ready'", sessionId = "s1")
            assertTrue("Expected POSIX command success, stderr=${step1.stderr}", step1.ok)
            assertEquals("ready", step1.stdout)
            assertFalse(step1.stdout.contains("__OSMAT_PWD__:"))
            assertTrue(step1.cwd.replace('\\', '/').endsWith("alpha/beta"))

            // Persistent cwd in subsequent command for session "s1"
            val step2 = shell.execute("echo hello > note.txt && cat note.txt", sessionId = "s1")
            assertTrue(step2.ok)
            assertEquals("hello", step2.stdout.trim())
            assertTrue(File(tempRoot, "alpha/beta/note.txt").isFile)

            // Non-zero exit code preserved across PWD sentinel wrapper
            val failing = shell.execute("(exit 7)", sessionId = "s1")
            assertFalse(failing.ok)
            assertEquals(7, failing.exitCode)

            // Sleep-polling guard
            val pollBlocked = shell.execute("while true; do sleep 1; done", sessionId = "s1")
            assertFalse(pollBlocked.ok)
            assertEquals("SLEEP_POLLING_FORBIDDEN", pollBlocked.errorCode)

            // Background subshells inheriting pipe FDs must not lose output or deadlock future runs
            for (i in 1..4) {
                val bg = shell.execute("(sleep 1 &) ; printf 'bg-$i'")
                assertTrue("Expected bg-$i to succeed without hanging, stderr=${bg.stderr}", bg.ok)
                assertEquals("bg-$i", bg.stdout)
            }
            val afterBg = shell.execute("printf 'still-responsive'")
            assertTrue(afterBg.ok)
            assertEquals("still-responsive", afterBg.stdout)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun posixShell_shizukuShellEnforcesAllowlistReadOnlyDumpsysArmAndLockGates() = runTest {
        val tempRoot = Files.createTempDirectory("osmat-shizuku-shell-").toFile()
        var keyguardLocked = false
        val kp = KeyPairGenerator.getInstance("EC").apply {
            initialize(ECGenParameterSpec("secp256r1"))
        }.generateKeyPair()
        val controller = ShizukuController(
            isKeyguardLockedProvider = { keyguardLocked },
            hardwarePublicKeyProvider = { kp.public },
        )
        val manager = ShizukuBinderManager(context = null, controller = controller)
        val capturedArgv = ArrayList<List<String>>()
        val shell = EmbeddedPosixShell(
            workspaceRoot = tempRoot,
            shizukuRunner = { argv, _, idempotent ->
                capturedArgv.add(argv)
                ShizukuBinderManager.ShizukuExecResult(
                    exitCode = 0,
                    stdout = "uid=2000 idempotent=$idempotent argv=${argv.joinToString(" ")}",
                )
            },
            shizukuManager = manager,
            shizukuController = controller,
        )
        try {
            // 1. UI automation binaries and shell escapes are completely disallowed in shizuku-shell
            for (forbidden in listOf("input tap 100 200", "am start -n a/.B", "uiautomator dump", "sh -c id")) {
                val res = shell.execute(forbidden, engine = "shizuku-shell")
                assertFalse("Expected $forbidden blocked", res.ok)
                assertEquals("DISALLOWED_SHIZUKU_COMMAND", res.errorCode)
            }

            // 2. Read-only diagnostics work while disarmed; mutating dumpsys subcommands are NOT read-only
            val roRes = shell.execute("wm size", engine = "shizuku-shell")
            assertTrue(roRes.ok)
            assertEquals(listOf("wm", "size"), capturedArgv.single())
            assertTrue(roRes.stdout.contains("idempotent=true"))

            assertTrue(EmbeddedPosixShell.isReadOnlyShizukuTokens(listOf("dumpsys", "activity", "activities")))
            for (mutating in listOf(
                listOf("dumpsys", "battery", "unplug"),
                listOf("dumpsys", "battery", "set", "level", "5"),
                listOf("dumpsys", "battery", "reset"),
                listOf("dumpsys", "deviceidle", "force-idle"),
                listOf("dumpsys", "deviceidle", "whitelist", "+com.foo"),
                listOf("dumpsys", "deviceidle", "enable"),
                listOf("dumpsys", "deviceidle", "disable"),
            )) {
                assertFalse("Expected mutating dumpsys $mutating not read-only", EmbeddedPosixShell.isReadOnlyShizukuTokens(mutating))
            }

            // 3. Mutating allowlisted commands require armed + unlocked state
            val mutDisarmed = shell.execute("settings put global stay_on_while_plugged_in 0", engine = "shizuku-shell")
            assertFalse(mutDisarmed.ok)
            assertEquals("SHIZUKU_DISARMED", mutDisarmed.errorCode)

            val ch = controller.issueArmChallenge()
            val sigHex = Signature.getInstance("SHA256withECDSA").run {
                initSign(kp.private); update(ch.challengeBytes); sign()
            }.joinToString("") { "%02x".format(it) }
            assertTrue(controller.armWithSignature(sigHex))

            keyguardLocked = true
            val mutLocked = shell.execute("wm size 720x1280", engine = "shizuku-shell")
            assertFalse(mutLocked.ok)
            assertEquals("USER_UNLOCK_REQUIRED", mutLocked.errorCode)

            keyguardLocked = false
            val mutArmed = shell.execute("wm size 720x1280", engine = "shizuku-shell")
            assertTrue(mutArmed.ok)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun posixShell_preservesCwdAcrossLargeStdoutAndCjkSpacesWhileCappingStdoutAndCleaningTmpFiles() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-posix-large-cwd-").toFile()
        try {
            val shell = EmbeddedPosixShell(workspaceRoot = tempRoot)
            val relTarget = "中文 目录/sub'dir test"
            val targetDir = File(tempRoot, relTarget).apply { mkdirs() }
            val escapedRel = relTarget.replace("'", "'\"'\"'")

            // Emit > 140 KB of stdout after cd into CJK + space + single-quote directory
            val cmd = "cd '$escapedRel' && awk 'BEGIN{for(i=0;i<2400;i++) printf \"%063d\\n\", i}'"
            val res = shell.execute(cmd, sessionId = "large-cwd")
            assertTrue("Expected command success, stderr=${res.stderr}", res.ok)
            assertTrue(
                "Expected stdout <= 128 KB, got ${res.stdout.toByteArray(StandardCharsets.UTF_8).size}",
                res.stdout.toByteArray(StandardCharsets.UTF_8).size <= EmbeddedPosixShell.MAX_OUTPUT_BYTES,
            )
            assertFalse("Stdout must not leak PWD sentinel", res.stdout.contains("__OSMAT_PWD__:"))
            assertEquals(targetDir.canonicalPath, File(res.cwd).canonicalPath)

            // Follow-up command must still run inside targetDir
            val followUp = shell.execute("printf 'ok' > marker.txt && (pwd -W 2>/dev/null || pwd)", sessionId = "large-cwd")
            assertTrue("Expected follow-up pwd success, stderr=${followUp.stderr}", followUp.ok)
            assertTrue("Expected marker.txt inside targetDir", File(targetDir, "marker.txt").isFile)
            assertEquals(
                targetDir.canonicalPath,
                EmbeddedPosixShell.resolvePlatformPath(followUp.stdout.trim(), tempRoot).canonicalPath,
            )
            assertEquals(targetDir.canonicalPath, File(followUp.cwd).canonicalPath)

            val leftoverPwdFiles = File(tempRoot, ".tmp")
                .listFiles { f -> f.name.startsWith("osmat-pwd-") }
                .orEmpty()
            assertEquals("Expected zero leftover osmat-pwd-* temp files", 0, leftoverPwdFiles.size)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun posixShell_timeoutTerminatesDescendantProcessTreeWithoutTouchingUnrelatedProcesses() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-posix-timeout-tree-").toFile()
        val isWindows = File.separatorChar == '\\'
        val unrelated = if (isWindows) {
            ProcessBuilder("cmd.exe", "/c", "ping -n 16 127.0.0.1 >nul").start()
        } else {
            ProcessBuilder(EmbeddedPosixShell.resolvePosixShellBinary(), "-c", "sleep 15").start()
        }
        val childPidFile = File(tempRoot, "child.pid")
        val grandchildPidFile = File(tempRoot, "grandchild.pid")
        var winTreeProc: Process? = null
        try {
            val shell = EmbeddedPosixShell(workspaceRoot = tempRoot)
            if (isWindows) {
                val startedAt = System.currentTimeMillis()
                val res = shell.execute("exec sleep 15", sessionId = "timeout-tree", timeoutMs = 600L)
                val elapsed = System.currentTimeMillis() - startedAt
                assertFalse("Expected timeout failure", res.ok)
                assertTrue("Expected timedOut=true", res.timedOut)
                assertEquals("COMMAND_TIMEOUT", res.errorCode)
                assertTrue("Timeout should return promptly (< 3000ms), got ${elapsed}ms", elapsed < 3_000L)

                // Verify recursive ProcessTreeReaper against a real 3-level Win32 process tree (cmd -> cmd -> ping)
                winTreeProc = ProcessBuilder("cmd.exe", "/c", "cmd.exe /c ping -n 16 127.0.0.1 >nul").start()
                val waitEnd = System.nanoTime() + 3_000_000_000L
                var descendants = emptyList<ProcessHandle>()
                while (System.nanoTime() < waitEnd) {
                    val rootPid = Process::class.java.getMethod("pid").invoke(winTreeProc) as Long
                    descendants = ProcessHandle.of(rootPid).map { it.descendants().collect(java.util.stream.Collectors.toList()) }.orElse(emptyList())
                    if (descendants.any { it.info().command().orElse("").endsWith("PING.EXE", ignoreCase = true) }) break
                    delay(30)
                }
                assertTrue("Expected nested cmd/ping descendants", descendants.size >= 2)
                ProcessTreeReaper.terminateProcessTree(winTreeProc)
                val reapEnd = System.nanoTime() + 1_500_000_000L
                while (System.nanoTime() < reapEnd && descendants.any { it.isAlive }) delay(20)
                assertTrue("All Win32 descendants should be terminated", descendants.none { it.isAlive })
                assertTrue("Unrelated process must remain alive", unrelated.isAlive)
            } else {
                writeTreeTestScripts(tempRoot)
                val res = shell.execute("sh ./run_child.sh & wait", sessionId = "timeout-tree", timeoutMs = 800L)
                assertFalse("Expected timeout failure", res.ok)
                assertTrue("Expected timedOut=true", res.timedOut)
                assertEquals("COMMAND_TIMEOUT", res.errorCode)

                val childPid = childPidFile.takeIf { it.isFile }?.readText()?.trim()?.toLongOrNull()
                val grandchildPid = grandchildPidFile.takeIf { it.isFile }?.readText()?.trim()?.toLongOrNull()
                assertNotNull("Expected child PID recorded", childPid)
                assertNotNull("Expected grandchild PID recorded", grandchildPid)

                val deadline = System.nanoTime() + 1_500_000_000L
                while (System.nanoTime() < deadline &&
                    (isProcessAlive(childPid!!) || isProcessAlive(grandchildPid!!))
                ) {
                    delay(20)
                }
                assertFalse("Child PID $childPid should be terminated on timeout", isProcessAlive(childPid!!))
                assertFalse("Grandchild PID $grandchildPid should be terminated on timeout", isProcessAlive(grandchildPid!!))
                assertTrue("Unrelated process must remain alive", unrelated.isAlive)
            }

            val leftoverTmpFiles = File(tempRoot, ".tmp")
                .listFiles { f -> f.name.startsWith("osmat-pwd-") || f.name.startsWith("osmat-cmd-") }
                .orEmpty()
            assertEquals("Expected zero leftover osmat temp files", 0, leftoverTmpFiles.size)
        } finally {
            winTreeProc?.let { ProcessTreeReaper.terminateProcessTree(it) }
            ProcessTreeReaper.terminateProcessTree(unrelated)
            cleanupRecordedPid(childPidFile)
            cleanupRecordedPid(grandchildPidFile)
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun posixShell_cancellationTerminatesDescendantProcessTreePromptly() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-posix-cancel-tree-").toFile()
        val isWindows = File.separatorChar == '\\'
        val childPidFile = File(tempRoot, "child.pid")
        val grandchildPidFile = File(tempRoot, "grandchild.pid")
        try {
            val shell = EmbeddedPosixShell(workspaceRoot = tempRoot)
            val cmd = if (isWindows) {
                "exec sleep 15"
            } else {
                writeTreeTestScripts(tempRoot)
                "sh ./run_child.sh & wait"
            }
            var activeProc: Process? = null
            val deferred = async(Dispatchers.IO) {
                shell.execute(cmd, sessionId = "cancel-tree", timeoutMs = 15_000L, onActiveProcess = { activeProc = it })
            }
            val waitStart = System.nanoTime()
            if (isWindows) {
                while (System.nanoTime() - waitStart < 3_000_000_000L && activeProc == null) delay(20)
                delay(250)
            } else {
                while (System.nanoTime() - waitStart < 4_000_000_000L &&
                    (!childPidFile.isFile || childPidFile.length() == 0L ||
                        !grandchildPidFile.isFile || grandchildPidFile.length() == 0L)
                ) {
                    delay(20)
                }
            }
            val spawnedProc = activeProc
            assertNotNull("Expected active process before cancel", spawnedProc)
            val winDescs = if (isWindows) {
                val rootPid = Process::class.java.getMethod("pid").invoke(spawnedProc!!) as Long
                ProcessHandle.of(rootPid).map { it.descendants().collect(java.util.stream.Collectors.toList()) }.orElse(emptyList())
            } else {
                emptyList()
            }
            val childPid = if (isWindows) null else childPidFile.readText().trim().toLong()
            val grandchildPid = if (isWindows) null else grandchildPidFile.readText().trim().toLong()
            if (!isWindows) {
                assertTrue("Expected child alive before cancel", isProcessAlive(childPid!!))
                assertTrue("Expected grandchild alive before cancel", isProcessAlive(grandchildPid!!))
            }

            val cancelStartMs = System.currentTimeMillis()
            deferred.cancel()
            val cancelCallMs = System.currentTimeMillis() - cancelStartMs
            assertTrue("cancel() must not block caller thread, took ${cancelCallMs}ms", cancelCallMs < 200L)
            var cancelled = false
            try {
                deferred.await()
            } catch (_: CancellationException) {
                cancelled = true
            }
            val cancelElapsedMs = System.currentTimeMillis() - cancelStartMs
            assertTrue("Expected CancellationException", cancelled)
            assertTrue("Expected prompt cancellation (< 2000ms), got ${cancelElapsedMs}ms", cancelElapsedMs < 2000L)

            val deadline = System.nanoTime() + 1_500_000_000L
            if (isWindows) {
                while (System.nanoTime() < deadline && (spawnedProc!!.isAlive || winDescs.any { it.isAlive })) delay(20)
                assertFalse("Spawned shell should be terminated on cancel", spawnedProc!!.isAlive)
                assertTrue("All descendants should be terminated on cancel", winDescs.none { it.isAlive })
            } else {
                while (System.nanoTime() < deadline &&
                    (isProcessAlive(childPid!!) || isProcessAlive(grandchildPid!!))
                ) {
                    delay(20)
                }
                assertFalse("Child PID $childPid should be terminated on cancel", isProcessAlive(childPid!!))
                assertFalse("Grandchild PID $grandchildPid should be terminated on cancel", isProcessAlive(grandchildPid!!))
            }

            val leftoverTmpFiles = File(tempRoot, ".tmp")
                .listFiles { f -> f.name.startsWith("osmat-pwd-") || f.name.startsWith("osmat-cmd-") }
                .orEmpty()
            assertEquals("Expected zero leftover osmat temp files", 0, leftoverTmpFiles.size)
        } finally {
            cleanupRecordedPid(childPidFile)
            cleanupRecordedPid(grandchildPidFile)
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun androidRunRegistry_abortRunTerminatesDescendantProcessTreePromptly() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-registry-abort-tree-").toFile()
        val isWindows = File.separatorChar == '\\'
        val childPidFile = File(tempRoot, "child.pid")
        val grandchildPidFile = File(tempRoot, "grandchild.pid")
        val registry = AndroidRunRegistry()
        try {
            val shell = EmbeddedPosixShell(workspaceRoot = tempRoot)
            val cmd = prepareTreeCommand(tempRoot, isWindows)
            val activeProc = AtomicReference<Process?>()
            registry.startDetachedRun("run-abort-tree", "sess-abort-tree") { handle ->
                shell.execute(cmd, sessionId = "sess-abort-tree", timeoutMs = 15_000L, onActiveProcess = {
                    activeProc.set(it)
                    handle.setActiveProcess(it)
                })
            }
            val spawnedProc = awaitTreeSpawned(isWindows, { activeProc.get() }, childPidFile, grandchildPidFile)
            val winDescs = collectWinDescendants(isWindows, spawnedProc)
            val (childPid, grandchildPid) = readAliveTreePids(isWindows, childPidFile, grandchildPidFile)

            val abortStartMs = System.currentTimeMillis()
            val (aborted, sid) = registry.abortRun("run-abort-tree")
            val abortCallMs = System.currentTimeMillis() - abortStartMs
            assertTrue("Expected abortRun to find active run", aborted)
            assertEquals("sess-abort-tree", sid)
            assertTrue("abortRun must return in < 200ms, took ${abortCallMs}ms", abortCallMs < 200L)

            assertTreeTerminated(isWindows, spawnedProc, winDescs, childPid, grandchildPid, "abortRun")
        } finally {
            registry.close()
            cleanupRecordedPid(childPidFile)
            cleanupRecordedPid(grandchildPidFile)
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun androidRunRegistry_supersedingRunTerminatesPriorDescendantProcessTree() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-registry-supersede-tree-").toFile()
        val isWindows = File.separatorChar == '\\'
        val childPidFile = File(tempRoot, "child.pid")
        val grandchildPidFile = File(tempRoot, "grandchild.pid")
        val registry = AndroidRunRegistry()
        try {
            val shell = EmbeddedPosixShell(workspaceRoot = tempRoot)
            val cmd = prepareTreeCommand(tempRoot, isWindows)
            val activeProc = AtomicReference<Process?>()
            registry.startDetachedRun("run-supersede-1", "sess-supersede") { handle ->
                shell.execute(cmd, sessionId = "sess-supersede", timeoutMs = 15_000L, onActiveProcess = {
                    activeProc.set(it)
                    handle.setActiveProcess(it)
                })
            }
            val spawnedProc = awaitTreeSpawned(isWindows, { activeProc.get() }, childPidFile, grandchildPidFile)
            val winDescs = collectWinDescendants(isWindows, spawnedProc)
            val (childPid, grandchildPid) = readAliveTreePids(isWindows, childPidFile, grandchildPidFile)

            val replacementOutcome = CompletableDeferred<EmbeddedPosixShell.ShellExecOutcome>()
            registry.startDetachedRun("run-supersede-2", "sess-supersede") { handle ->
                replacementOutcome.complete(
                    shell.execute("printf 'superseded-ok'", sessionId = "sess-supersede", timeoutMs = 5_000L, onActiveProcess = { handle.setActiveProcess(it) }),
                )
            }
            assertTreeTerminated(isWindows, spawnedProc, winDescs, childPid, grandchildPid, "supersession")
            val outcome = withTimeout(5_000L) { replacementOutcome.await() }
            assertTrue("Expected superseding run to succeed, stderr=${outcome.stderr}", outcome.ok)
            assertEquals("superseded-ok", outcome.stdout)
        } finally {
            registry.close()
            cleanupRecordedPid(childPidFile)
            cleanupRecordedPid(grandchildPidFile)
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun androidRunRegistry_lateSetActiveProcessAfterAbortTerminatesDescendantProcessTree() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-registry-late-proc-").toFile()
        val isWindows = File.separatorChar == '\\'
        val childPidFile = File(tempRoot, "child.pid")
        val grandchildPidFile = File(tempRoot, "grandchild.pid")
        val registry = AndroidRunRegistry()
        var lateProc: Process? = null
        try {
            val capturedHandle = CompletableDeferred<AndroidRunRegistry.RunHandle>()
            registry.startDetachedRun("run-late-proc", "sess-late-proc") { handle ->
                capturedHandle.complete(handle)
                awaitCancellation()
            }
            val handle = withTimeout(2_000L) { capturedHandle.await() }
            val (aborted, _) = registry.abortRun("run-late-proc")
            assertTrue("Expected abortRun to succeed before late registration", aborted)

            val cmd = prepareTreeCommand(tempRoot, isWindows)
            lateProc = ProcessBuilder(EmbeddedPosixShell.resolvePosixShellBinary(), "-c", cmd).directory(tempRoot).start()
            val spawnedProc = awaitTreeSpawned(isWindows, { lateProc }, childPidFile, grandchildPidFile)
            val winDescs = collectWinDescendants(isWindows, spawnedProc)
            val (childPid, grandchildPid) = readAliveTreePids(isWindows, childPidFile, grandchildPidFile)

            val registerStartMs = System.currentTimeMillis()
            handle.setActiveProcess(spawnedProc)
            val registerCallMs = System.currentTimeMillis() - registerStartMs
            assertTrue("Late setActiveProcess must not block caller thread, took ${registerCallMs}ms", registerCallMs < 200L)

            assertTreeTerminated(isWindows, spawnedProc, winDescs, childPid, grandchildPid, "late setActiveProcess")
        } finally {
            lateProc?.let { ProcessTreeReaper.terminateProcessTree(it) }
            registry.close()
            cleanupRecordedPid(childPidFile)
            cleanupRecordedPid(grandchildPidFile)
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun processTreeReaper_parsesProcStatPpidSafelyWithSpacesAndParens() {
        assertEquals(567L, ProcessTreeReaper.parsePpidFromProcStat("1234 (sh) S 567 1234 1234 0 -1"))
        assertEquals(890L, ProcessTreeReaper.parsePpidFromProcStat("2345 (my (weird) proc 1) R 890 2345 1 0 -1"))
        assertNull(ProcessTreeReaper.parsePpidFromProcStat("malformed-stat-line"))
    }

    private fun prepareTreeCommand(root: File, isWindows: Boolean): String = if (isWindows) {
        "exec sleep 15"
    } else {
        writeTreeTestScripts(root)
        "sh ./run_child.sh & wait"
    }

    private suspend fun awaitTreeSpawned(
        isWindows: Boolean,
        procProvider: () -> Process?,
        childPidFile: File,
        grandchildPidFile: File,
    ): Process {
        val waitStart = System.nanoTime()
        if (isWindows) {
            while (System.nanoTime() - waitStart < 3_000_000_000L && procProvider() == null) delay(20)
            delay(250)
        } else {
            while (System.nanoTime() - waitStart < 4_000_000_000L &&
                (procProvider() == null || !childPidFile.isFile || childPidFile.length() == 0L ||
                    !grandchildPidFile.isFile || grandchildPidFile.length() == 0L)
            ) {
                delay(20)
            }
        }
        return procProvider() ?: error("Expected active process before cancellation")
    }

    private fun collectWinDescendants(isWindows: Boolean, proc: Process): List<ProcessHandle> = if (isWindows) {
        val rootPid = Process::class.java.getMethod("pid").invoke(proc) as Long
        ProcessHandle.of(rootPid).map { it.descendants().collect(java.util.stream.Collectors.toList()) }.orElse(emptyList())
    } else {
        emptyList()
    }

    private fun readAliveTreePids(isWindows: Boolean, childPidFile: File, grandchildPidFile: File): Pair<Long?, Long?> {
        if (isWindows) return null to null
        val childPid = childPidFile.readText().trim().toLong()
        val grandchildPid = grandchildPidFile.readText().trim().toLong()
        assertTrue("Expected child PID $childPid alive before cancel", isProcessAlive(childPid))
        assertTrue("Expected grandchild PID $grandchildPid alive before cancel", isProcessAlive(grandchildPid))
        return childPid to grandchildPid
    }

    private suspend fun assertTreeTerminated(
        isWindows: Boolean,
        spawnedProc: Process,
        winDescs: List<ProcessHandle>,
        childPid: Long?,
        grandchildPid: Long?,
        trigger: String,
    ) {
        val deadline = System.nanoTime() + 1_500_000_000L
        if (isWindows) {
            while (System.nanoTime() < deadline && (spawnedProc.isAlive || winDescs.any { it.isAlive })) delay(20)
            assertFalse("Spawned shell should be terminated on $trigger", spawnedProc.isAlive)
            assertTrue("All descendants should be terminated on $trigger", winDescs.none { it.isAlive })
        } else {
            while (System.nanoTime() < deadline && (isProcessAlive(childPid!!) || isProcessAlive(grandchildPid!!))) delay(20)
            assertFalse("Child PID $childPid should be terminated on $trigger", isProcessAlive(childPid!!))
            assertFalse("Grandchild PID $grandchildPid should be terminated on $trigger", isProcessAlive(grandchildPid!!))
        }
    }

    private fun writeTreeTestScripts(root: File) {
        File(root, "run_child.sh").writeText(
            "#!/bin/sh\n(cat /proc/\$\$/winpid 2>/dev/null || echo \$\$) > child.pid\nsh ./run_grandchild.sh &\nwait\n",
            StandardCharsets.UTF_8,
        )
        File(root, "run_grandchild.sh").writeText(
            "#!/bin/sh\n(cat /proc/\$\$/winpid 2>/dev/null || echo \$\$) > grandchild.pid\nsleep 15\n",
            StandardCharsets.UTF_8,
        )
    }

    private fun isProcessAlive(pid: Long): Boolean {
        val handle = ProcessHandle.of(pid)
        return handle.isPresent && handle.get().isAlive
    }

    private fun cleanupRecordedPid(file: File) {
        val pid = file.takeIf { it.isFile }?.readText()?.trim()?.toLongOrNull() ?: return
        ProcessHandle.of(pid).ifPresent { h ->
            h.descendants().forEach { runCatching { it.destroyForcibly() } }
            runCatching { h.destroyForcibly() }
        }
    }
}
