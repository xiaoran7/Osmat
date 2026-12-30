package dev.tanner.osmat

import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.privilege.EmbeddedTermuxBootstrap
import dev.tanner.osmat.privilege.TermuxSecondStageRunner
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.nio.charset.StandardCharsets
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

/**
 * Isolated temp-directory regression tests for [EmbeddedTermuxBootstrap]:
 * symlink & chmod verification, rollback-safe `usr-backup` swaps, stale backup recovery,
 * second-launch idempotency, CJK/space script repair, atomic-move fallback, missing shell
 * diagnostics, and non-default ABI `SHA256SUMS` verification.
 *
 * Author: Tanner
 */
class EmbeddedTermuxBootstrapEdgeCasesTest {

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

    private fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    @Test
    fun firstExtractCreatesExecutableBashAndRealShSymlinkAndSecondLaunchIsIdempotent() {
        val root = Files.createTempDirectory("osmat-bootstrap-first-").toFile()
        try {
            val zip = buildZip(
                mapOf(
                    "bin/bash" to "#!/bin/sh\necho bootstrap-ok\n",
                    "SYMLINKS.txt" to "bash←bin/sh\n",
                ),
            )
            var providerCalls = 0
            val bootstrap = EmbeddedTermuxBootstrap(File(root, "files"), "aarch64") { name ->
                if (name == "bootstrap-aarch64.zip") {
                    providerCalls++
                    ByteArrayInputStream(zip)
                } else {
                    null
                }
            }

            val first = bootstrap.ensureInstalled()
            assertEquals(EmbeddedTermuxBootstrap.STATE_READY, first.state)
            assertTrue(first.ready)

            val bash = File(bootstrap.prefixDir, "bin/bash")
            val shPath = File(bootstrap.prefixDir, "bin/sh").toPath()
            assertTrue("Expected bin/bash executable", bash.isFile && bash.canExecute())
            assertTrue("Expected bin/sh entry to exist", Files.exists(shPath, LinkOption.NOFOLLOW_LINKS))
            if (File.separatorChar == '/') {
                assertTrue("Expected bin/sh to be a POSIX symlink", Files.isSymbolicLink(shPath))
                assertEquals("bash", Files.readSymbolicLink(shPath).toString())
            }
            assertFalse("Expected usr-staging cleaned up", bootstrap.stagingDir.exists())
            assertFalse("Expected usr-backup cleaned up", bootstrap.backupDir.exists())

            val marker = File(bootstrap.prefixDir, "etc/keep-me.txt").apply {
                parentFile?.mkdirs()
                writeText("preserve", StandardCharsets.UTF_8)
            }
            val callsAfterFirst = providerCalls
            val second = bootstrap.ensureInstalled()
            assertEquals(EmbeddedTermuxBootstrap.STATE_READY, second.state)
            assertEquals("Second launch must not re-read bootstrap zip", callsAfterFirst, providerCalls)
            assertEquals("preserve", marker.readText(StandardCharsets.UTF_8))
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun swapRenameFailureRollsBackExistingPrefixAndCleansStaging() {
        val root = Files.createTempDirectory("osmat-bootstrap-rollback-").toFile()
        try {
            val files = File(root, "files")
            val zip = buildZip(mapOf("bin/bash" to "#!/bin/sh\necho new\n"))

            // Case A: prefixDir -> backupDir succeeds, stagingDir -> prefixDir fails -> backup restored
            val bootstrapA = EmbeddedTermuxBootstrap(File(files, "case-a"), "aarch64") { name ->
                if (name == "bootstrap-aarch64.zip") ByteArrayInputStream(zip) else null
            }
            val priorFileA = File(bootstrapA.prefixDir, "etc/prior.conf").apply {
                parentFile?.mkdirs()
                writeText("prior-state-a", StandardCharsets.UTF_8)
            }
            bootstrapA.directoryRenamer = { from, to ->
                if (from == bootstrapA.stagingDir && to == bootstrapA.prefixDir) false else from.renameTo(to)
            }
            val failedA = bootstrapA.ensureInstalled()
            assertEquals(EmbeddedTermuxBootstrap.STATE_FAILED, failedA.state)
            assertFalse(failedA.ready)
            assertNotNull(failedA.lastError)
            assertTrue("Prior prefix must be restored", priorFileA.isFile)
            assertEquals("prior-state-a", priorFileA.readText(StandardCharsets.UTF_8))
            assertFalse("Staging must be deleted on failure", bootstrapA.stagingDir.exists())
            assertFalse("Backup must be moved back to prefix", bootstrapA.backupDir.exists())

            // Case B: prefixDir -> backupDir fails -> prior prefix stays untouched, staging cleaned
            val bootstrapB = EmbeddedTermuxBootstrap(File(files, "case-b"), "aarch64") { name ->
                if (name == "bootstrap-aarch64.zip") ByteArrayInputStream(zip) else null
            }
            val priorFileB = File(bootstrapB.prefixDir, "etc/prior.conf").apply {
                parentFile?.mkdirs()
                writeText("prior-state-b", StandardCharsets.UTF_8)
            }
            bootstrapB.directoryRenamer = { from, to ->
                if (from == bootstrapB.prefixDir && to == bootstrapB.backupDir) false else from.renameTo(to)
            }
            val failedB = bootstrapB.ensureInstalled()
            assertEquals(EmbeddedTermuxBootstrap.STATE_FAILED, failedB.state)
            assertTrue("Prior prefix must remain untouched", priorFileB.isFile)
            assertEquals("prior-state-b", priorFileB.readText(StandardCharsets.UTF_8))
            assertFalse("Staging must be deleted on backup failure", bootstrapB.stagingDir.exists())
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun startupRecoversStaleUsrBackupWhenPrefixIsAbsent() {
        val root = Files.createTempDirectory("osmat-bootstrap-recover-").toFile()
        try {
            val files = File(root, "files")
            val bootstrap = EmbeddedTermuxBootstrap(files, "aarch64") {
                error("Should recover usr-backup without reading archive")
            }
            val backupBash = File(bootstrap.backupDir, "bin/bash").apply {
                parentFile?.mkdirs()
                writeText("#!/bin/sh\necho recovered\n", StandardCharsets.UTF_8)
                setExecutable(true, true)
            }
            val backupNote = File(bootstrap.backupDir, "etc/note.txt").apply {
                parentFile?.mkdirs()
                writeText("survived-crash", StandardCharsets.UTF_8)
            }
            assertTrue(backupBash.canExecute())
            assertTrue(backupNote.isFile)
            assertFalse(bootstrap.prefixDir.exists())

            val recovered = bootstrap.ensureInstalled()
            assertEquals(EmbeddedTermuxBootstrap.STATE_READY, recovered.state)
            assertTrue(recovered.ready)
            assertTrue(File(bootstrap.prefixDir, "bin/bash").canExecute())
            assertEquals("survived-crash", File(bootstrap.prefixDir, "etc/note.txt").readText(StandardCharsets.UTF_8))
            assertFalse("usr-backup should be moved into usr", bootstrap.backupDir.exists())
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun repairPackageScriptsHandlesCjkSpacesQuotedStringsUserEditsAndAtomicFallback() {
        val base = Files.createTempDirectory("osmat-cjk-").toFile()
        try {
            val spacedRoot = File(base, "中文 目录/osmat space").apply { mkdirs() }
            val files = File(spacedRoot, "files")
            val stockPkg = buildString {
                append("#!/bin/sh\n")
                append("helper=/data/data/com.termux/files/usr/bin/termux-setup-package-manager\n")
                append("quoted=\"/data/data/com.termux/files/usr/etc/apt\"\n")
                append("single='/data/data/com.termux/cache/apt/archives'\n")
                append("cache=/data/data/com.termux/cache/apt/archives\n")
                append("joined=/data/data/com.termux/files/usr/bin:/data/data/com.termux/files/usr/local/bin\n")
                append("printf '%s|%s|%s|%s|%s' \"\$helper\" \"\$quoted\" \"\$single\" \"\$cache\" \"\$joined\"\n")
            }
            val zip = buildZip(
                mapOf(
                    "bin/bash" to "#!/bin/sh\n",
                    "bin/pkg" to stockPkg,
                ),
            )
            val bootstrap = EmbeddedTermuxBootstrap(files, "aarch64") { name ->
                if (name == "bootstrap-aarch64.zip") ByteArrayInputStream(zip) else null
            }
            assertEquals(EmbeddedTermuxBootstrap.STATE_READY, bootstrap.ensureInstalled().state)

            val pkg = File(bootstrap.prefixDir, "bin/pkg")
            val repaired = pkg.readText(StandardCharsets.UTF_8)
            val expectedPrefix = bootstrap.prefixDir.absolutePath
            val expectedCache = File(files.canonicalFile.parentFile, "cache").absolutePath
            assertFalse("No stock Termux prefix should remain", repaired.contains("/data/data/com.termux/"))
            assertTrue(repaired.contains("\"$expectedPrefix/bin/termux-setup-package-manager\""))
            assertTrue(repaired.contains("\"$expectedPrefix/etc/apt\""))
            assertTrue(repaired.contains("'$expectedCache/apt/archives'"))
            assertTrue(repaired.contains("\"$expectedCache/apt/archives\""))
            assertTrue(repaired.contains("\"$expectedPrefix/bin\":\"$expectedPrefix/local/bin\""))

            if (File.separatorChar == '/') {
                val proc = ProcessBuilder("/bin/sh", pkg.absolutePath).redirectErrorStream(true).start()
                val out = proc.inputStream.bufferedReader(StandardCharsets.UTF_8).readText()
                assertEquals("Repaired script must execute cleanly in /bin/sh: $out", 0, proc.waitFor())
                assertEquals(
                    "$expectedPrefix/bin/termux-setup-package-manager|$expectedPrefix/etc/apt|$expectedCache/apt/archives|$expectedCache/apt/archives|$expectedPrefix/bin:$expectedPrefix/local/bin",
                    out,
                )
            }

            // Windows-style drive paths must preserve single backslashes both unquoted and double-quoted
            val winPlain = EmbeddedTermuxBootstrap.rewriteStockTermuxPaths(
                "#!/bin/sh\nsource /data/data/com.termux/files/usr/bin/pkg\ncache=/data/data/com.termux/cache/apt\n",
                "C:\\Users\\dev\\files\\usr",
                "C:\\Users\\dev\\cache",
            )
            assertTrue(winPlain.contains("source C:\\Users\\dev\\files\\usr/bin/pkg"))
            assertTrue(winPlain.contains("cache=C:\\Users\\dev\\cache/apt"))
            assertFalse("Windows path backslashes must not be double-escaped", winPlain.contains("\\\\"))

            val winSpaced = EmbeddedTermuxBootstrap.rewriteStockTermuxPaths(
                "#!/bin/sh\nhelper=/data/data/com.termux/files/usr/bin/pkg\nquoted=\"/data/data/com.termux/files/usr/etc/apt\"\n",
                "C:\\Users\\dev\\中文 目录\\files\\usr",
                "C:\\Users\\dev\\中文 目录\\cache",
            )
            assertTrue(winSpaced.contains("helper=\"C:\\Users\\dev\\中文 目录\\files\\usr/bin/pkg\""))
            assertTrue(winSpaced.contains("quoted=\"C:\\Users\\dev\\中文 目录\\files\\usr/etc/apt\""))
            assertFalse("Windows spaced path backslashes must not be double-escaped", winSpaced.contains("\\\\"))

            // User-modified script without stock Termux paths must remain untouched
            val customPkg = "#!/bin/sh\necho user-custom-pkg\n"
            pkg.writeText(customPkg, StandardCharsets.UTF_8)
            assertEquals(EmbeddedTermuxBootstrap.STATE_READY, bootstrap.ensureInstalled().state)
            assertEquals(customPkg, pkg.readText(StandardCharsets.UTF_8))

            // AtomicMoveNotSupportedException must fall back cleanly to REPLACE_EXISTING
            val src = File(spacedRoot, "src.tmp").apply { writeText("new-content", StandardCharsets.UTF_8) }
            val dst = File(spacedRoot, "dst.sh").apply { writeText("old-content", StandardCharsets.UTF_8) }
            var calls = 0
            EmbeddedTermuxBootstrap.moveWithAtomicFallback(src.toPath(), dst.toPath()) { s, t, opts ->
                calls++
                if (StandardCopyOption.ATOMIC_MOVE in opts) {
                    throw AtomicMoveNotSupportedException(s.toString(), t.toString(), "simulated")
                }
                Files.move(s, t, *opts)
            }
            assertEquals(2, calls)
            assertEquals("new-content", dst.readText(StandardCharsets.UTF_8))
        } finally {
            base.deleteRecursively()
        }
    }

    @Test
    fun repairPackageScriptsRewritesBareStockRootsAndPreservesLookalikes() {
        val base = Files.createTempDirectory("osmat-bare-prefix-").toFile()
        try {
            val spacedRoot = File(base, "中文 目录/osmat space").apply { mkdirs() }
            val files = File(spacedRoot, "files")
            val stockPkg = buildString {
                append("#!/bin/sh\n")
                append("TERMUX_PREFIX=\"/data/data/com.termux/files/usr\"\n")
                append("PREFIX_DQ=\"\${UNSET_P1:-/data/data/com.termux/files/usr}\"\n")
                append("PREFIX_UQ=\${UNSET_P2:-/data/data/com.termux/files/usr}\n")
                append("CACHE_SQ='/data/data/com.termux/cache'\n")
                append("CACHE_UQ=/data/data/com.termux/cache\n")
                append("PREFIX_UQ_RAW=/data/data/com.termux/files/usr\n")
                append("KEEP_USR2=/data/data/com.termux/files/usr2/bin\n")
                append("KEEP_CACHE_OLD=/data/data/com.termux/cache_old\n")
                append("printf '%s|%s|%s|%s|%s|%s|%s|%s' \"\$TERMUX_PREFIX\" \"\$PREFIX_DQ\" \"\$PREFIX_UQ\" \"\$CACHE_SQ\" \"\$CACHE_UQ\" \"\$PREFIX_UQ_RAW\" \"\$KEEP_USR2\" \"\$KEEP_CACHE_OLD\"\n")
            }
            val stockChangeRepo = "#!/bin/sh\nTERMUX_PREFIX=\"/data/data/com.termux/files/usr\"\nprintf '%s' \"\$TERMUX_PREFIX\"\n"
            val zip = buildZip(mapOf("bin/bash" to "#!/bin/sh\n", "bin/pkg" to stockPkg, "bin/termux-change-repo" to stockChangeRepo))
            val bootstrap = EmbeddedTermuxBootstrap(files, "aarch64") { name ->
                if (name == "bootstrap-aarch64.zip") ByteArrayInputStream(zip) else null
            }
            assertEquals(EmbeddedTermuxBootstrap.STATE_READY, bootstrap.ensureInstalled().state)

            val pkg = File(bootstrap.prefixDir, "bin/pkg")
            val changeRepo = File(bootstrap.prefixDir, "bin/termux-change-repo")
            val expectedPrefix = bootstrap.prefixDir.absolutePath
            val expectedCache = File(files.canonicalFile.parentFile, "cache").absolutePath
            val pkgRepaired = pkg.readText(StandardCharsets.UTF_8)
            val repoRepaired = changeRepo.readText(StandardCharsets.UTF_8)

            assertTrue(pkgRepaired.contains("TERMUX_PREFIX=\"$expectedPrefix\""))
            assertTrue(pkgRepaired.contains("PREFIX_DQ=\"\${UNSET_P1:-$expectedPrefix}\""))
            assertTrue(pkgRepaired.contains("PREFIX_UQ=\${UNSET_P2:-\"$expectedPrefix\"}"))
            assertTrue(pkgRepaired.contains("CACHE_SQ='$expectedCache'"))
            assertTrue(pkgRepaired.contains("CACHE_UQ=\"$expectedCache\""))
            assertTrue(pkgRepaired.contains("PREFIX_UQ_RAW=\"$expectedPrefix\""))
            assertTrue("Lookalike usr2 must stay untouched", pkgRepaired.contains("KEEP_USR2=/data/data/com.termux/files/usr2/bin"))
            assertTrue("Lookalike cache_old must stay untouched", pkgRepaired.contains("KEEP_CACHE_OLD=/data/data/com.termux/cache_old"))
            assertTrue(repoRepaired.contains("TERMUX_PREFIX=\"$expectedPrefix\""))
            assertFalse("No stock bare prefix should remain in termux-change-repo", repoRepaired.contains("/data/data/com.termux/"))

            // Shebang lookalike stays untouched while bare root in Windows path avoids spurious slash
            val shebangLookalike = "#!/data/data/com.termux/files/usr2/bin/sh\nP=/data/data/com.termux/files/usr\n"
            val shebangOut = EmbeddedTermuxBootstrap.rewriteStockTermuxPaths(shebangLookalike, "C:\\Users\\dev\\files\\usr", "C:\\Users\\dev\\cache")
            assertEquals("#!/data/data/com.termux/files/usr2/bin/sh\nP=C:\\Users\\dev\\files\\usr\n", shebangOut)

            if (File.separatorChar == '/') {
                val proc = ProcessBuilder("/bin/sh", pkg.absolutePath).redirectErrorStream(true).start()
                val out = proc.inputStream.bufferedReader(StandardCharsets.UTF_8).readText()
                assertEquals("Repaired bare-prefix pkg must execute cleanly: $out", 0, proc.waitFor())
                assertEquals(
                    "$expectedPrefix|$expectedPrefix|$expectedPrefix|$expectedCache|$expectedCache|$expectedPrefix|/data/data/com.termux/files/usr2/bin|/data/data/com.termux/cache_old",
                    out,
                )
            }

            // Second-launch idempotency preserves repaired content and user-modified scripts without stock paths
            assertEquals(EmbeddedTermuxBootstrap.STATE_READY, bootstrap.ensureInstalled().state)
            assertEquals(pkgRepaired, pkg.readText(StandardCharsets.UTF_8))
            val customRepo = "#!/bin/sh\necho custom-repo\n"
            changeRepo.writeText(customRepo, StandardCharsets.UTF_8)
            assertEquals(EmbeddedTermuxBootstrap.STATE_READY, bootstrap.ensureInstalled().state)
            assertEquals(customRepo, changeRepo.readText(StandardCharsets.UTF_8))
        } finally {
            base.deleteRecursively()
        }
    }

    @Test
    fun missingShellAfterExtractionReportsStateFailedWithDiagnosticDetails() {
        val root = Files.createTempDirectory("osmat-bootstrap-noshell-").toFile()
        try {
            val zip = buildZip(mapOf("etc/profile" to "export FOO=1\n"))
            val bootstrap = EmbeddedTermuxBootstrap(File(root, "files"), "x86_64") { name ->
                if (name == "bootstrap-x86_64.zip") ByteArrayInputStream(zip) else null
            }
            val priorConfig = File(bootstrap.prefixDir, "etc/prior.conf").apply {
                parentFile?.mkdirs()
                writeText("keep-existing-prefix", StandardCharsets.UTF_8)
            }
            val st = bootstrap.ensureInstalled()
            assertFalse(st.ready)
            assertEquals(EmbeddedTermuxBootstrap.STATE_FAILED, st.state)
            val err = st.lastError.orEmpty()
            assertTrue("Expected archive name in lastError: $err", err.contains("bootstrap-x86_64.zip"))
            assertTrue("Expected ABI in lastError: $err", err.contains("x86_64"))
            assertTrue("Expected prefix path in lastError: $err", err.contains(bootstrap.prefixDir.absolutePath))
            assertTrue("Existing prefix must remain untouched when archive lacks shell", priorConfig.isFile)
            assertEquals("keep-existing-prefix", priorConfig.readText(StandardCharsets.UTF_8))
            assertFalse("Broken staging archive must not overwrite prefix", File(bootstrap.prefixDir, "etc/profile").exists())
            assertFalse("Staging dir must be cleaned up", bootstrap.stagingDir.exists())
            assertFalse("Backup dir must not be left behind", bootstrap.backupDir.exists())
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun validatesNonDefaultAbiAndSha256SumsBinaryModeEntries() {
        val root = Files.createTempDirectory("osmat-bootstrap-abi-").toFile()
        try {
            val zip = buildZip(mapOf("bin/bash" to "#!/bin/sh\necho x86_64\n"))
            val digest = sha256Hex(zip)
            val shaText = "# bootstrap checksums\n$digest *bootstrap-x86_64.zip\n"

            val ok = EmbeddedTermuxBootstrap(
                filesRoot = File(root, "ok"),
                abiName = "x86_64",
                requireSha256Sums = true,
            ) { name ->
                when (name) {
                    "bootstrap-x86_64.zip" -> ByteArrayInputStream(zip)
                    "SHA256SUMS" -> ByteArrayInputStream(shaText.toByteArray(StandardCharsets.UTF_8))
                    else -> null
                }
            }
            val ready = ok.ensureInstalled()
            assertEquals(EmbeddedTermuxBootstrap.STATE_READY, ready.state)
            assertEquals("x86_64", ready.abi)
            assertEquals("bootstrap-x86_64.zip", ready.expectedArchive)

            val wrongAbiSha = EmbeddedTermuxBootstrap(
                filesRoot = File(root, "wrong-abi"),
                abiName = "arm",
                requireSha256Sums = true,
            ) { name ->
                when (name) {
                    "bootstrap-arm.zip" -> ByteArrayInputStream(zip)
                    "SHA256SUMS" -> ByteArrayInputStream(shaText.toByteArray(StandardCharsets.UTF_8))
                    else -> null
                }
            }
            assertEquals(EmbeddedTermuxBootstrap.STATE_FAILED, wrongAbiSha.ensureInstalled().state)
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun freshInstallStaysInstallingUntilSecondStageCompletesAndWritesLock() {
        val root = Files.createTempDirectory("osmat-bootstrap-stage2-gate-").toFile()
        try {
            val secondStageRel = "etc/termux/termux-bootstrap/second-stage/termux-bootstrap-second-stage.sh"
            val zip = buildZip(
                mapOf(
                    "bin/bash" to "#!/bin/sh\necho ok\n",
                    secondStageRel to "#!/bin/sh\necho second-stage\n",
                ),
            )
            val enteredSecondStage = CountDownLatch(1)
            val allowFinish = CountDownLatch(1)
            val runs = AtomicInteger(0)
            val bootstrap = EmbeddedTermuxBootstrap(File(root, "files"), "aarch64") { name ->
                if (name == "bootstrap-aarch64.zip") ByteArrayInputStream(zip) else null
            }
            bootstrap.secondStageRunner = { _, script, _ ->
                runs.incrementAndGet()
                enteredSecondStage.countDown()
                assertTrue("Timed out waiting for test release", allowFinish.await(5, TimeUnit.SECONDS))
                File(script.parentFile, "${script.name}.lock").writeText("done\n", StandardCharsets.UTF_8)
                null
            }

            val asyncStart = bootstrap.ensureInstalledAsync()
            assertFalse("Must not be ready before second-stage finishes", asyncStart.ready)
            assertEquals(EmbeddedTermuxBootstrap.STATE_INSTALLING, asyncStart.state)
            assertTrue("Expected second-stage runner to start", enteredSecondStage.await(5, TimeUnit.SECONDS))

            // Even though swapStagingIntoPrefix() already exposed bin/bash, status() must stay INSTALLING
            assertNotNull("Expected bin/bash already swapped into prefix", bootstrap.resolveShellBinary())
            val midInstall = bootstrap.status()
            assertFalse("Must not report ready while second-stage is active", midInstall.ready)
            assertEquals(EmbeddedTermuxBootstrap.STATE_INSTALLING, midInstall.state)
            assertNull(midInstall.bashPath)

            allowFinish.countDown()
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
            var finalStatus = bootstrap.status()
            while (!finalStatus.ready && System.nanoTime() < deadline) {
                Thread.sleep(10)
                finalStatus = bootstrap.status()
            }
            assertTrue("Expected READY after second-stage lock created, got $finalStatus", finalStatus.ready)
            assertEquals(EmbeddedTermuxBootstrap.STATE_READY, finalStatus.state)
            assertNotNull(finalStatus.bashPath)
            assertNull(finalStatus.lastError)
            assertEquals(1, runs.get())

            // Re-running ensureInstalled() after .lock exists must skip second-stage
            val again = bootstrap.ensureInstalled()
            assertTrue(again.ready)
            assertEquals(EmbeddedTermuxBootstrap.STATE_READY, again.state)
            assertEquals("Completed .lock must skip second-stage", 1, runs.get())
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun pendingSecondStageOnRestartReportsNotExtractedAndRecoversViaPrepareInstalledPrefix() {
        val root = Files.createTempDirectory("osmat-bootstrap-stage2-restart-").toFile()
        try {
            val files = File(root, "files")
            val bash = File(files, "usr/bin/bash").apply {
                parentFile?.mkdirs()
                writeText("#!/bin/sh\necho ok\n", StandardCharsets.UTF_8)
                setExecutable(true, true)
            }
            assertTrue(bash.canExecute())
            val script = File(files, "usr/etc/termux/termux-bootstrap/second-stage/termux-bootstrap-second-stage.sh").apply {
                parentFile?.mkdirs()
                writeText("#!/bin/sh\necho init\n", StandardCharsets.UTF_8)
                setExecutable(true, true)
            }
            val lockFile = File(script.parentFile, "${script.name}.lock")
            assertFalse(lockFile.exists())

            val entered = CountDownLatch(1)
            val release = CountDownLatch(1)
            val runs = AtomicInteger(0)
            val restarted = EmbeddedTermuxBootstrap(files, "aarch64") {
                error("Recovery of installed prefix must not re-read bootstrap archive")
            }
            restarted.secondStageRunner = { _, s, _ ->
                runs.incrementAndGet()
                entered.countDown()
                assertTrue(release.await(5, TimeUnit.SECONDS))
                File(s.parentFile, "${s.name}.lock").writeText("ok\n", StandardCharsets.UTF_8)
                null
            }

            // Crash/restart state without .lock and with null lastError reports NOT_EXTRACTED for auto-trigger
            val before = restarted.status()
            assertFalse(before.ready)
            assertEquals(EmbeddedTermuxBootstrap.STATE_NOT_EXTRACTED, before.state)
            assertNull(before.bashPath)
            assertNull(before.lastError)

            val triggered = restarted.ensureInstalledAsync()
            assertFalse(triggered.ready)
            assertEquals(EmbeddedTermuxBootstrap.STATE_INSTALLING, triggered.state)
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            assertEquals(EmbeddedTermuxBootstrap.STATE_INSTALLING, restarted.status().state)

            release.countDown()
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
            var recovered = restarted.status()
            while (!recovered.ready && System.nanoTime() < deadline) {
                Thread.sleep(10)
                recovered = restarted.status()
            }
            assertTrue("Expected READY after restart recovery, got $recovered", recovered.ready)
            assertEquals(EmbeddedTermuxBootstrap.STATE_READY, recovered.state)
            assertTrue(lockFile.exists())
            assertEquals(1, runs.get())

            // Already-ready prefix with .lock stays READY immediately
            assertEquals(EmbeddedTermuxBootstrap.STATE_READY, restarted.ensureInstalled().state)
            assertEquals(1, runs.get())
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun secondStageFailuresRecordLastErrorAndRecoverOnRetry() {
        val root = Files.createTempDirectory("osmat-bootstrap-stage2-fail-").toFile()
        try {
            val secondStageRel = "etc/termux/termux-bootstrap/second-stage/termux-bootstrap-second-stage.sh"
            val zip = buildZip(
                mapOf(
                    "bin/bash" to "#!/bin/sh\necho ok\n",
                    secondStageRel to "#!/bin/sh\nexit 7\n",
                ),
            )
            var archiveReads = 0
            val bootstrap = EmbeddedTermuxBootstrap(File(root, "files"), "aarch64") { name ->
                if (name == "bootstrap-aarch64.zip") {
                    archiveReads++
                    ByteArrayInputStream(zip)
                } else {
                    null
                }
            }

            // 1. Fresh install with exit-0 script that forgets to create .lock -> STATE_FAILED
            bootstrap.secondStageRunner = { _, _, _ -> null }
            val missingLock = bootstrap.ensureInstalled()
            assertFalse(missingLock.ready)
            assertEquals(EmbeddedTermuxBootstrap.STATE_FAILED, missingLock.state)
            assertTrue("Expected lock error, got ${missingLock.lastError}", missingLock.lastError.orEmpty().contains(".lock"))
            assertEquals(1, archiveReads)

            // 2. Non-zero exit code via real process on POSIX (or simulated on non-POSIX) -> STATE_FAILED
            if (File.separatorChar == '/' && File("/bin/sh").exists()) {
                bootstrap.secondStageRunner = { _, script, env ->
                    bootstrap.runSecondStageProcess(File("/bin/sh"), script, env, timeoutSeconds = 5L)
                }
            } else {
                bootstrap.secondStageRunner = { _, _, _ -> "Termux second-stage setup failed with exit code 7." }
            }
            val exitFail = bootstrap.ensureInstalled()
            assertFalse(exitFail.ready)
            assertEquals(EmbeddedTermuxBootstrap.STATE_FAILED, exitFail.state)
            assertTrue("Expected exit code 7 in lastError, got ${exitFail.lastError}", exitFail.lastError.orEmpty().contains("7"))
            assertEquals("Retry must reuse extracted prefix", 1, archiveReads)

            // 3. Timeout via real process on POSIX (or simulated on non-POSIX) -> STATE_FAILED
            val scriptFile = File(bootstrap.prefixDir, secondStageRel)
            if (File.separatorChar == '/' && File("/bin/sh").exists()) {
                scriptFile.writeText("#!/bin/sh\nsleep 5\n", StandardCharsets.UTF_8)
                bootstrap.secondStageRunner = { _, script, env ->
                    bootstrap.runSecondStageProcess(File("/bin/sh"), script, env, timeoutSeconds = 1L)
                }
            } else {
                bootstrap.secondStageRunner = { _, _, _ -> "Termux second-stage setup timed out after 1s." }
            }
            val timedOut = bootstrap.ensureInstalled()
            assertFalse(timedOut.ready)
            assertEquals(EmbeddedTermuxBootstrap.STATE_FAILED, timedOut.state)
            assertTrue("Expected timeout in lastError, got ${timedOut.lastError}", timedOut.lastError.orEmpty().contains("timed out"))

            // 4. Process exception -> STATE_FAILED
            bootstrap.secondStageRunner = { _, _, _ -> throw IOException("execve denied") }
            val threw = bootstrap.ensureInstalled()
            assertFalse(threw.ready)
            assertEquals(EmbeddedTermuxBootstrap.STATE_FAILED, threw.state)
            assertTrue("Expected exception message, got ${threw.lastError}", threw.lastError.orEmpty().contains("execve denied"))

            // 5. Retry succeeds and writes .lock -> clears lastError and transitions to STATE_READY
            bootstrap.secondStageRunner = { _, script, _ ->
                File(script.parentFile, "${script.name}.lock").writeText("recovered\n", StandardCharsets.UTF_8)
                null
            }
            val recovered = bootstrap.ensureInstalled()
            assertTrue("Expected READY after retry recovery, got $recovered", recovered.ready)
            assertEquals(EmbeddedTermuxBootstrap.STATE_READY, recovered.state)
            assertNull(recovered.lastError)
            assertEquals("Retry recovery must not re-read archive", 1, archiveReads)
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun stateFailedDoesNotAutoRetryOnEmbeddedTermuxOrPosixAndManualRetryStillWorks() = runBlocking {
        val root = Files.createTempDirectory("osmat-bootstrap-failed-gate-").toFile()
        try {
            val badZip = buildZip(mapOf("etc/profile" to "export BROKEN=1\n"))
            val goodZip = buildZip(mapOf("bin/bash" to "#!/bin/sh\necho ok\n"))
            val archiveReads = AtomicInteger(0)
            val serveGoodZip = AtomicBoolean(false)

            val bootstrap = EmbeddedTermuxBootstrap(File(root, "files"), "aarch64") { name ->
                if (name == "bootstrap-aarch64.zip") {
                    archiveReads.incrementAndGet()
                    ByteArrayInputStream(if (serveGoodZip.get()) goodZip else badZip)
                } else {
                    null
                }
            }

            // Trigger initial failure -> STATE_FAILED with diagnostic lastError
            val initial = bootstrap.ensureInstalled()
            assertEquals(EmbeddedTermuxBootstrap.STATE_FAILED, initial.state)
            val expectedErr = initial.lastError
            assertNotNull("Expected non-null lastError on STATE_FAILED", expectedErr)
            val readsAfterFail = archiveReads.get()

            val shell = EmbeddedPosixShell(
                workspaceRoot = File(root, "workspace"),
                termuxBootstrap = bootstrap,
            )

            // Repeated embedded-termux calls must return STATE_FAILED + lastError with 0 extra archive reads
            repeat(5) { idx ->
                val res = shell.execute("echo hi", sessionId = "fail-termux-$idx", engine = EmbeddedPosixShell.ENGINE_EMBEDDED_TERMUX)
                assertFalse("Expected embedded-termux failure on call $idx", res.ok)
                assertEquals(EmbeddedTermuxBootstrap.STATE_FAILED, res.errorCode)
                assertEquals(expectedErr, res.stderr)
            }
            assertEquals("embedded-termux on STATE_FAILED must trigger 0 extra archive reads", readsAfterFail, archiveReads.get())

            // Repeated posix calls must run via /system/bin/sh with 0 extra archive reads and preserve STATE_FAILED
            repeat(3) { idx ->
                val res = shell.execute("printf 'posix-ok-$idx'", sessionId = "fail-posix-$idx", engine = EmbeddedPosixShell.ENGINE_POSIX)
                assertTrue("Expected posix fallback success on call $idx, stderr=${res.stderr}", res.ok)
                assertEquals(EmbeddedPosixShell.ENGINE_POSIX, res.engine)
                assertEquals("posix-ok-$idx", res.stdout)
            }
            assertEquals("posix on STATE_FAILED must trigger 0 extra archive reads", readsAfterFail, archiveReads.get())
            assertEquals(EmbeddedTermuxBootstrap.STATE_FAILED, bootstrap.status().state)
            assertEquals(expectedErr, bootstrap.status().lastError)

            // Explicit manual retry via ensureInstalledAsync() must still retry and reach STATE_READY
            serveGoodZip.set(true)
            val retryStart = bootstrap.ensureInstalledAsync()
            assertEquals(EmbeddedTermuxBootstrap.STATE_INSTALLING, retryStart.state)
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
            var afterRetry = bootstrap.status()
            while (!afterRetry.ready && System.nanoTime() < deadline) {
                Thread.sleep(10)
                afterRetry = bootstrap.status()
            }
            assertTrue("Expected READY after explicit manual retry, got $afterRetry", afterRetry.ready)
            assertEquals(EmbeddedTermuxBootstrap.STATE_READY, afterRetry.state)
            assertNull(afterRetry.lastError)
            assertTrue("Manual retry should read archive", archiveReads.get() > readsAfterFail)
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun secondStageTimeoutReapsGrandchildTreeAndCapturesBoundedStderrTail() {
        val tailBuf = TermuxSecondStageRunner.BoundedTailBuffer(maxBytes = 16)
        val megabyte = ByteArray(1024 * 1024) { 'A'.code.toByte() }
        tailBuf.append(megabyte)
        val utf8Suffix = "终TAIL-99".toByteArray(StandardCharsets.UTF_8)
        tailBuf.append(utf8Suffix)
        assertTrue("Expected bounded bytes <= 16", tailBuf.snapshotBytes().size <= 16)
        assertTrue("Expected retained UTF-8 suffix", tailBuf.snapshotText().endsWith("TAIL-99"))
        assertEquals(
            "line1 | line2",
            TermuxSecondStageRunner.sanitizeTailExcerpt("line1\u0007\r\n\n  line2 \u0000\n"),
        )

        if (File.separatorChar != '/' || !File("/bin/sh").exists()) return

        val root = Files.createTempDirectory("osmat-stage2-reap-").toFile()
        val childPidFile = File(root, "child.pid")
        val grandchildPidFile = File(root, "grandchild.pid")
        try {
            val filesDir = File(root, "files")
            val bootstrap = EmbeddedTermuxBootstrap(filesDir, "aarch64") { null }
            bootstrap.homeDir.mkdirs()

            // 1. Timeout with SIGTERM-ignoring child + grandchild must reap full tree and capture stderr tail
            val timeoutScript = File(root, "timeout-stage2.sh").apply {
                writeText(
                    """
                    #!/bin/sh
                    echo "STAGE2_TIMEOUT_DIAG_LINE" >&2
                    sh -c 'trap "" TERM; echo $$ > "${childPidFile.absolutePath}"; sleep 30 & echo $! > "${grandchildPidFile.absolutePath}"; wait' &
                    wait
                    """.trimIndent() + "\n",
                    StandardCharsets.UTF_8,
                )
                setExecutable(true, true)
            }
            val timeoutErr = bootstrap.runSecondStageProcess(
                File("/bin/sh"),
                timeoutScript,
                bootstrap.buildEnvironment(System.getenv("PATH")),
                timeoutSeconds = 1L,
            )
            assertNotNull("Expected timeout error", timeoutErr)
            assertTrue("Expected timed out message, got $timeoutErr", timeoutErr!!.contains("timed out"))
            assertTrue("Expected stderr tail in timeout error, got $timeoutErr", timeoutErr.contains("STAGE2_TIMEOUT_DIAG_LINE"))

            val childPid = childPidFile.takeIf { it.isFile }?.readText()?.trim()?.toLongOrNull()
            val grandchildPid = grandchildPidFile.takeIf { it.isFile }?.readText()?.trim()?.toLongOrNull()
            assertNotNull("Expected child PID recorded", childPid)
            assertNotNull("Expected grandchild PID recorded", grandchildPid)

            val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(1500)
            while (System.nanoTime() < deadline &&
                (isPidAlive(childPid!!) || isPidAlive(grandchildPid!!))
            ) {
                Thread.sleep(20)
            }
            assertFalse("Child PID $childPid must not survive timeout", isPidAlive(childPid!!))
            assertFalse("Grandchild PID $grandchildPid must not survive timeout", isPidAlive(grandchildPid!!))

            // 2. Non-zero exit with > 2 MiB output must stay bounded without deadlock and retain final stderr marker
            val noisyScript = File(root, "noisy-fail-stage2.sh").apply {
                writeText(
                    """
                    #!/bin/sh
                    awk 'BEGIN{for(i=0;i<36000;i++) printf "%063d\n", i}'
                    echo "STAGE2_FINAL_STDERR_MARKER_42" >&2
                    exit 13
                    """.trimIndent() + "\n",
                    StandardCharsets.UTF_8,
                )
                setExecutable(true, true)
            }
            val exitErr = bootstrap.runSecondStageProcess(
                File("/bin/sh"),
                noisyScript,
                bootstrap.buildEnvironment(System.getenv("PATH")),
                timeoutSeconds = 10L,
            )
            assertNotNull("Expected non-zero exit error", exitErr)
            assertTrue("Expected exit code 13, got $exitErr", exitErr!!.contains("exit code 13"))
            assertTrue("Expected final stderr marker, got $exitErr", exitErr.contains("STAGE2_FINAL_STDERR_MARKER_42"))
            assertTrue("Expected bounded error length (< 1024), got ${exitErr.length}", exitErr.length < 1024)
        } finally {
            cleanupPidFile(childPidFile)
            cleanupPidFile(grandchildPidFile)
            root.deleteRecursively()
        }
    }

    private fun isPidAlive(pid: Long): Boolean {
        val handle = ProcessHandle.of(pid)
        return handle.isPresent && handle.get().isAlive
    }

    private fun cleanupPidFile(file: File) {
        val pid = file.takeIf { it.isFile }?.readText()?.trim()?.toLongOrNull() ?: return
        ProcessHandle.of(pid).ifPresent { h ->
            h.descendants().forEach { runCatching { it.destroyForcibly() } }
            runCatching { h.destroyForcibly() }
        }
    }
}
