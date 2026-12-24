package dev.tanner.osmat

import dev.tanner.osmat.keepalive.AndroidRunRegistry
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.privilege.ProcessTreeReaper
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicReference

/**
 * JVM unit tests verifying [AndroidRunRegistry] routes abort, supersession, and late-registration
 * process cleanup through [ProcessTreeReaper] without blocking the caller thread or leaving
 * orphaned descendant shell processes.
 *
 * Author: Tanner
 */
class AndroidRunRegistryProcessTreeTest {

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
                    shell.execute(
                        "printf 'superseded-ok'",
                        sessionId = "sess-supersede",
                        timeoutMs = 5_000L,
                        onActiveProcess = { handle.setActiveProcess(it) },
                    ),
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
