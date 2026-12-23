package dev.tanner.osmat.privilege

import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import java.io.File
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.stream.Collectors
import java.util.stream.Stream

/**
 * Recursive descendant process-tree reaper for [EmbeddedPosixShell].
 *
 * Supports both Android API 26+ (`/proc/<pid>/stat` + `Os.kill`) and JVM 9+ (`ProcessHandle`)
 * without blocking coroutine cancellation callbacks on the caller thread.
 *
 * Author: Tanner
 */
internal object ProcessTreeReaper {

    private const val SIGTERM_NUM = 15
    private const val SIGKILL_NUM = 9

    private val reapPool = ThreadPoolExecutor(
        4, 4, 30L, TimeUnit.SECONDS, LinkedBlockingQueue(),
    ) { r ->
        Thread(r, "osmat-proc-reap").apply { isDaemon = true }
    }.apply { allowCoreThreadTimeOut(true) }

    fun submitTermination(task: () -> Unit) {
        runCatching {
            reapPool.execute { runCatching { task() } }
        }.onFailure {
            runCatching {
                Thread({ runCatching { task() } }, "osmat-proc-reap-fallback").apply { isDaemon = true }.start()
            }
        }
    }

    fun terminateProcessTree(proc: Process) {
        val rootPid = extractProcessPid(proc)
        val selfPid = currentProcessPid()
        val handleDescs = collectProcessHandleDescendants(proc)
        val procDescs = if (rootPid != null && rootPid > 1L) collectProcDescendants(setOf(rootPid), selfPid) else emptyList()

        for (pid in procDescs.asReversed()) sendSignal(pid, SIGTERM_NUM, selfPid)
        for (h in handleDescs.asReversed()) destroyProcessHandle(h, forcible = false)
        if (rootPid != null && rootPid > 1L) sendSignal(rootPid, SIGTERM_NUM, selfPid)
        runCatching { proc.destroy() }

        val graceDeadline = System.nanoTime() + 35_000_000L
        while (System.nanoTime() < graceDeadline && (proc.isAlive || procDescs.any { isPidAlive(it) })) {
            runCatching { Thread.sleep(5L) }
        }

        val finalDescs = if (rootPid != null && rootPid > 1L) {
            val seeds = LinkedHashSet<Long>(procDescs.size + 1).apply {
                add(rootPid)
                addAll(procDescs)
            }
            (procDescs + collectProcDescendants(seeds, selfPid)).distinct()
        } else {
            procDescs
        }
        for (pid in finalDescs.asReversed()) {
            if (isPidAlive(pid)) sendSignal(pid, SIGKILL_NUM, selfPid)
        }
        for (h in (handleDescs + collectProcessHandleDescendants(proc)).asReversed()) {
            destroyProcessHandle(h, forcible = true)
        }
        if (rootPid != null && rootPid > 1L && (proc.isAlive || isPidAlive(rootPid))) {
            sendSignal(rootPid, SIGKILL_NUM, selfPid)
        }
        runCatching { if (proc.isAlive) proc.destroyForcibly() }
        runCatching { proc.waitFor(20L, TimeUnit.MILLISECONDS) }
    }

    internal fun parsePpidFromProcStat(stat: String): Long? {
        val closeParen = stat.lastIndexOf(')')
        if (closeParen < 0 || closeParen + 3 >= stat.length) return null
        return stat.substring(closeParen + 1).trimStart().split(' ', limit = 3).getOrNull(1)?.toLongOrNull()
    }

    private fun isAndroidOsAvailable(): Boolean = runCatching { Os.getpid() }.getOrDefault(0) > 0

    private fun processHandleClass(): Class<*>? = runCatching { Class.forName("java.lang.ProcessHandle") }.getOrNull()

    private fun processHandleOf(pid: Long): Any? = runCatching {
        val opt = processHandleClass()?.getMethod("of", Long::class.javaPrimitiveType)?.invoke(null, pid) as? java.util.Optional<*>
        opt?.orElse(null)
    }.getOrNull()

    private fun extractProcessPid(proc: Process): Long? {
        runCatching { (Process::class.java.getMethod("pid").invoke(proc) as? Long)?.takeIf { it > 0L } }.getOrNull()?.let { return it }
        var cls: Class<*>? = proc.javaClass
        while (cls != null && cls != Any::class.java) {
            runCatching { (cls.getDeclaredField("pid").apply { isAccessible = true }.get(proc) as? Number)?.toLong()?.takeIf { it > 0L } }
                .getOrNull()?.let { return it }
            cls = cls.superclass
        }
        return null
    }

    private fun currentProcessPid(): Long =
        runCatching { Os.getpid().toLong() }.getOrNull()?.takeIf { it > 0L }
            ?: runCatching { processHandleClass()?.let { c -> c.getMethod("pid").invoke(c.getMethod("current").invoke(null)) as? Long } }.getOrNull()
            ?: -1L

    private fun collectProcDescendants(rootPids: Set<Long>, selfPid: Long): List<Long> {
        val procDir = File("/proc").takeIf { it.isDirectory } ?: return emptyList()
        val childrenByParent = HashMap<Long, MutableList<Long>>()
        for (entry in procDir.listFiles().orEmpty()) {
            val pid = entry.name.toLongOrNull() ?: continue
            val ppid = runCatching { File(entry, "stat").readText() }.getOrNull()?.let(::parsePpidFromProcStat) ?: continue
            if (ppid > 0L) childrenByParent.getOrPut(ppid) { ArrayList(2) }.add(pid)
        }
        val result = ArrayList<Long>()
        val visited = HashSet<Long>(rootPids)
        val queue = ArrayDeque<Long>(rootPids)
        while (queue.isNotEmpty()) {
            for (child in childrenByParent[queue.removeFirst()].orEmpty()) {
                if (child > 1L && child != selfPid && visited.add(child)) {
                    result.add(child)
                    queue.addLast(child)
                }
            }
        }
        return result
    }

    private fun isPidAlive(pid: Long): Boolean {
        if (pid <= 1L) return false
        if (File("/proc").isDirectory) {
            val stat = runCatching { File("/proc/$pid/stat").readText() }.getOrNull() ?: return false
            val closeParen = stat.lastIndexOf(')')
            return closeParen >= 0 && closeParen + 2 < stat.length && stat[closeParen + 2].let { it != 'Z' && it != 'X' }
        }
        return runCatching { processHandleOf(pid)?.let { processHandleClass()?.getMethod("isAlive")?.invoke(it) as? Boolean } == true }.getOrDefault(false)
    }

    private fun sendSignal(pid: Long, signal: Int, selfPid: Long) {
        if (pid <= 1L || pid == selfPid) return
        if (isAndroidOsAvailable()) {
            try {
                Os.kill(pid.toInt(), if (signal == SIGKILL_NUM) OsConstants.SIGKILL else OsConstants.SIGTERM)
                return
            } catch (_: ErrnoException) {
                return
            } catch (_: Throwable) {
            }
        }
        if (processHandleClass() != null) {
            processHandleOf(pid)?.let { destroyProcessHandle(it, forcible = signal == SIGKILL_NUM) }
            return
        }
        if (File.separatorChar != '\\') {
            runCatching { ProcessBuilder("kill", "-$signal", pid.toString()).start().waitFor(200L, TimeUnit.MILLISECONDS) }
        }
    }

    private fun collectProcessHandleDescendants(proc: Process): List<Any> = runCatching {
        val cls = processHandleClass() ?: return emptyList()
        val handle = Process::class.java.getMethod("toHandle").invoke(proc) ?: return emptyList()
        @Suppress("UNCHECKED_CAST")
        (cls.getMethod("descendants").invoke(handle) as? Stream<Any>)?.use { it.collect(Collectors.toList()) } ?: emptyList()
    }.getOrDefault(emptyList())

    private fun destroyProcessHandle(handle: Any, forcible: Boolean) {
        runCatching { processHandleClass()?.getMethod(if (forcible) "destroyForcibly" else "destroy")?.invoke(handle) }
    }
}
