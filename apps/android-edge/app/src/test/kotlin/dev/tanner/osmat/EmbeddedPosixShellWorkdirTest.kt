package dev.tanner.osmat

import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.InetSocketAddress
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files

/**
 * Isolated JVM unit tests for [EmbeddedPosixShell.execute] `workdir` validation,
 * one-shot directory scoping without mutating persistent `sessionCwds`, and
 * `POST /v1/android/termux/exec` HTTP 400 contract.
 *
 * Author: Tanner
 */
class EmbeddedPosixShellWorkdirTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun newTestWorkspace(prefix: String): Pair<File, File> {
        val tempRoot = Files.createTempDirectory(prefix).toFile()
        val workspace = File(tempRoot, "工作区 项目").apply { mkdirs() }
        return tempRoot to workspace
    }

    @Test
    fun missingWorkdirFailsFastForMultilineSemicolonAndOrCommandsWithoutSideEffects() = runBlocking {
        val (tempRoot, workspace) = newTestWorkspace("osmat-workdir-missing-")
        try {
            val shell = EmbeddedPosixShell(workspaceRoot = workspace)
            val missingDir = File(tempRoot, "不存在 目录").absolutePath
            val marker = File(workspace, "should-not-exist.txt")
            val commands = listOf(
                "echo line1\ntouch '${marker.absolutePath}'",
                "echo first; touch '${marker.absolutePath}'",
                "false || touch '${marker.absolutePath}'",
            )
            for (cmd in commands) {
                val res = shell.execute(command = cmd, sessionId = "s-missing", workdir = missingDir)
                assertFalse("Expected failure for command: $cmd", res.ok)
                assertEquals(-2, res.exitCode)
                assertEquals("INVALID_WORKDIR", res.errorCode)
                assertTrue("Expected stderr to mention missing path, got: ${res.stderr}", res.stderr.contains("不存在 目录"))
                assertFalse("Side-effect file must not be created for: $cmd", marker.exists())
                assertEquals(workspace.canonicalPath, shell.currentCwd("s-missing").canonicalPath)
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun regularFileAndControlCharsWorkdirRejectedWithInvalidWorkdir() = runBlocking {
        val (tempRoot, workspace) = newTestWorkspace("osmat-workdir-invalid-")
        try {
            val shell = EmbeddedPosixShell(workspaceRoot = workspace)
            val regularFile = File(workspace, "普通 文件.txt").apply { writeText("hello") }

            val fileRes = shell.execute("pwd", sessionId = "s-file", workdir = regularFile.absolutePath)
            assertFalse(fileRes.ok)
            assertEquals(-2, fileRes.exitCode)
            assertEquals("INVALID_WORKDIR", fileRes.errorCode)
            assertTrue(fileRes.stderr.contains("普通 文件.txt"))

            val controlWorkdirs = listOf(
                "${workspace.absolutePath}\necho pwn",
                "${workspace.absolutePath}\recho pwn",
                "\n${workspace.absolutePath}",
                "${workspace.absolutePath}\r",
                "${workspace.absolutePath}\u0000suffix",
            )
            for (badWorkdir in controlWorkdirs) {
                val res = shell.execute("pwd", sessionId = "s-ctrl", workdir = badWorkdir)
                assertFalse(res.ok)
                assertEquals(-2, res.exitCode)
                assertEquals("INVALID_WORKDIR", res.errorCode)
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun emptyCommandPrecedesWorkdirValidation() = runBlocking {
        val (tempRoot, workspace) = newTestWorkspace("osmat-workdir-empty-cmd-")
        try {
            val shell = EmbeddedPosixShell(workspaceRoot = workspace)
            val missingDir = File(tempRoot, "不存在 目录").absolutePath

            val withValidDir = shell.execute("   ", sessionId = "s-empty", workdir = workspace.absolutePath)
            assertFalse(withValidDir.ok)
            assertEquals(-2, withValidDir.exitCode)
            assertEquals("EMPTY_COMMAND", withValidDir.errorCode)

            val withMissingDir = shell.execute("", sessionId = "s-empty", workdir = missingDir)
            assertFalse(withMissingDir.ok)
            assertEquals(-2, withMissingDir.exitCode)
            assertEquals("EMPTY_COMMAND", withMissingDir.errorCode)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun validOneShotWorkdirRunsInTargetDirectoryWithoutMutatingSessionCwd() = runBlocking {
        val (tempRoot, workspace) = newTestWorkspace("osmat-workdir-oneshot-")
        try {
            val targetDir = File(workspace, "目标 目录").apply { mkdirs() }
            val subDir = File(targetDir, "子目录").apply { mkdirs() }
            val shell = EmbeddedPosixShell(workspaceRoot = workspace)
            val sessionId = "s-oneshot"

            assertEquals(workspace.canonicalPath, shell.currentCwd(sessionId).canonicalPath)

            // Absolute one-shot workdir + internal cd should report final cwd but not mutate sessionCwd
            val absRes = shell.execute("cd '子目录' && pwd", sessionId = sessionId, workdir = targetDir.absolutePath)
            assertTrue("Expected ok, got stderr=${absRes.stderr}", absRes.ok)
            assertEquals(0, absRes.exitCode)
            assertNull(absRes.errorCode)
            assertEquals(subDir.canonicalPath, File(absRes.stdout.trim()).canonicalPath)
            assertEquals(subDir.canonicalPath, File(absRes.cwd).canonicalPath)
            assertEquals(workspace.canonicalPath, shell.currentCwd(sessionId).canonicalPath)

            // Relative one-shot workdir resolves against currentCwd(sessionId) without mutating it
            val relRes = shell.execute("pwd", sessionId = sessionId, workdir = "目标 目录")
            assertTrue("Expected ok, got stderr=${relRes.stderr}", relRes.ok)
            assertEquals(targetDir.canonicalPath, File(relRes.stdout.trim()).canonicalPath)
            assertEquals(targetDir.canonicalPath, File(relRes.cwd).canonicalPath)
            assertEquals(workspace.canonicalPath, shell.currentCwd(sessionId).canonicalPath)

            // Space-only workdir behaves as unset and preserves persistent cd behavior
            val blankRes = shell.execute("cd '目标 目录' && pwd", sessionId = sessionId, workdir = "   ")
            assertTrue("Expected ok, got stderr=${blankRes.stderr}", blankRes.ok)
            assertEquals(targetDir.canonicalPath, File(blankRes.stdout.trim()).canonicalPath)
            assertEquals(targetDir.canonicalPath, shell.currentCwd(sessionId).canonicalPath)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun loopbackTermuxExecReturns400OnEmptyCommandAndInvalidWorkdirWithOutcomeJson() {
        val (tempRoot, workspace) = newTestWorkspace("osmat-loopback-termux-workdir-")
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            val shell = EmbeddedPosixShell(workspaceRoot = workspace)
            LoopbackControlServer(
                requestedPort = 0,
                assetLoader = { null },
                configStore = store,
                posixShell = shell,
                authToken = "test-secret",
            ).use { server ->
                val port = server.start()

                val emptyPayload = buildJsonObject {
                    put("command", "   ")
                    put("workdir", File(tempRoot, "不存在 目录").absolutePath)
                }.toString()
                val (emptyStatus, emptyBody) = postJson(port, "/v1/android/termux/exec", emptyPayload)
                assertEquals(400, emptyStatus)
                val emptyJson = json.parseToJsonElement(emptyBody).jsonObject
                assertEquals(false, emptyJson["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(-2, emptyJson["exitCode"]?.jsonPrimitive?.intOrNull)
                assertEquals("EMPTY_COMMAND", emptyJson["code"]?.jsonPrimitive?.content)

                val invalidPayload = buildJsonObject {
                    put("command", "pwd")
                    put("workdir", File(tempRoot, "不存在 目录").absolutePath)
                }.toString()
                val (invalidStatus, invalidBody) = postJson(port, "/v1/android/termux/exec", invalidPayload)
                assertEquals(400, invalidStatus)
                val invalidJson = json.parseToJsonElement(invalidBody).jsonObject
                assertEquals(false, invalidJson["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(-2, invalidJson["exitCode"]?.jsonPrimitive?.intOrNull)
                assertEquals("INVALID_WORKDIR", invalidJson["code"]?.jsonPrimitive?.content)
                assertTrue(invalidJson["stderr"]?.jsonPrimitive?.content.orEmpty().contains("不存在 目录"))
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun repeatedInvalidAndValidWorkdirRunsLeaveZeroResidualProcesses() = runBlocking {
        val (tempRoot, workspace) = newTestWorkspace("osmat-workdir-metrics-")
        try {
            val targetDir = File(workspace, "目标 目录").apply { mkdirs() }
            val missingDir = File(tempRoot, "不存在 目录").absolutePath
            val shell = EmbeddedPosixShell(workspaceRoot = workspace)
            val spawnedOnInvalid = mutableListOf<Process>()
            val spawnedOnValid = mutableListOf<Process>()

            repeat(10) {
                val bad = shell.execute(
                    command = "echo line1\necho line2",
                    sessionId = "s-repeat",
                    workdir = missingDir,
                    onActiveProcess = { proc -> if (proc != null) spawnedOnInvalid += proc },
                )
                assertFalse(bad.ok)
                assertEquals(-2, bad.exitCode)
                assertEquals("INVALID_WORKDIR", bad.errorCode)
            }
            assertTrue("Invalid workdir must fail before spawning any process", spawnedOnInvalid.isEmpty())

            repeat(5) {
                val ok = shell.execute(
                    command = "pwd",
                    sessionId = "s-repeat",
                    workdir = targetDir.absolutePath,
                    onActiveProcess = { proc -> if (proc != null) spawnedOnValid += proc },
                )
                assertTrue(ok.ok)
                assertEquals(0, ok.exitCode)
                assertEquals(targetDir.canonicalPath, File(ok.stdout.trim()).canonicalPath)
                assertEquals(workspace.canonicalPath, shell.currentCwd("s-repeat").canonicalPath)
            }
            assertEquals(5, spawnedOnValid.size)
            assertEquals(0, spawnedOnValid.count { it.isAlive })
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    private fun postJson(port: Int, path: String, body: String): Pair<Int, String> {
        val bodyBytes = body.toByteArray(StandardCharsets.UTF_8)
        Socket().use { sock ->
            sock.soTimeout = 5_000
            sock.connect(InetSocketAddress("127.0.0.1", port), 3_000)
            val req = buildString {
                append("POST ").append(path).append(" HTTP/1.1\r\n")
                append("Host: 127.0.0.1:").append(port).append("\r\n")
                append("X-Osmat-Token: test-secret\r\n")
                append("Content-Type: application/json\r\n")
                append("Content-Length: ").append(bodyBytes.size).append("\r\n")
                append("Connection: close\r\n\r\n")
            }
            sock.getOutputStream().apply {
                write(req.toByteArray(StandardCharsets.UTF_8))
                write(bodyBytes)
                flush()
            }
            val reader = BufferedReader(InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8))
            val statusLine = reader.readLine() ?: error("Empty HTTP response")
            val statusCode = statusLine.split(' ').getOrNull(1)?.toIntOrNull() ?: error("Invalid status line: $statusLine")
            var line: String?
            while (reader.readLine().also { line = it } != null && line!!.isNotEmpty()) {
                // consume headers
            }
            val respBody = reader.readText()
            return statusCode to respBody
        }
    }
}
