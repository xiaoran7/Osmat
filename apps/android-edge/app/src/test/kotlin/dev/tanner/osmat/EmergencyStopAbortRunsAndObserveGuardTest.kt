package dev.tanner.osmat

import android.content.ServiceConnection
import android.content.pm.PackageManager
import dev.tanner.osmat.keepalive.AndroidRunRegistry
import dev.tanner.osmat.keepalive.ApprovalActionReceiver
import dev.tanner.osmat.keepalive.GatewayStreamHub
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.privilege.ShizukuBinderManager
import dev.tanner.osmat.privilege.ShizukuController
import dev.tanner.osmat.privilege.ShizukuRuntimeProbe
import dev.tanner.osmat.privilege.ShizukuStepExecutor
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import rikka.shizuku.Shizuku
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

/**
 * JVM unit tests for wiring Android emergency stop to abort active runs in [AndroidRunRegistry]
 * and guarding [ShizukuStepExecutor.observeScreen] against disarmed/cancelled execution.
 *
 * Author: Tanner
 */
class EmergencyStopAbortRunsAndObserveGuardTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun generateEcKeyPair(): KeyPair = KeyPairGenerator.getInstance("EC").apply {
        initialize(ECGenParameterSpec("secp256r1"))
    }.generateKeyPair()

    private fun armController(controller: ShizukuController, kp: KeyPair) {
        val challenge = controller.issueArmChallenge()
        val sig = Signature.getInstance("SHA256withECDSA").run {
            initSign(kp.private)
            update(challenge.challengeBytes)
            sign()
        }.joinToString("") { "%02x".format(it) }
        assertTrue(controller.armWithSignature(sig))
        assertTrue(controller.isArmed)
    }

    private class FakeProbe(
        var binderAlive: Boolean = true,
        var permissionGranted: Boolean = true,
    ) : ShizukuRuntimeProbe {
        var unbindCalls = 0
        override fun isPackageInstalled(): Boolean = true
        override fun pingBinder(): Boolean = binderAlive
        override fun getVersion(): Int = 13
        override fun getUid(): Int = 2000
        override fun isPreV11(): Boolean = false
        override fun checkSelfPermission(): Int =
            if (permissionGranted) PackageManager.PERMISSION_GRANTED else PackageManager.PERMISSION_DENIED
        override fun requestPermission(requestCode: Int) {}
        override fun registerListeners(
            onBinderReceived: Shizuku.OnBinderReceivedListener,
            onBinderDead: Shizuku.OnBinderDeadListener,
            onPermissionResult: Shizuku.OnRequestPermissionResultListener,
        ) {}
        override fun bindUserService(args: Shizuku.UserServiceArgs?, connection: ServiceConnection): Boolean = false
        override fun unbindUserService(args: Shizuku.UserServiceArgs?, connection: ServiceConnection, remove: Boolean) {
            unbindCalls += 1
        }
    }

    @Test
    fun abortAllActiveRuns_abortsRunningAndApprovalWaitingRunsAndEmitsTerminalRunAborted() = runBlocking {
        val dismissedApprovals = CopyOnWriteArrayList<String>()
        val run1Terminal = CompletableDeferred<String>()
        val run2Terminal = CompletableDeferred<String>()
        val run1Entered = CompletableDeferred<Unit>()
        val run2ApprovalPosted = CompletableDeferred<String>()
        val registry = AndroidRunRegistry(
            streamHub = GatewayStreamHub(),
            onApprovalDismissed = { approvalId -> dismissedApprovals.add(approvalId) },
            onRunEvent = { runId, event, dataJson ->
                if (event == "run_error") {
                    if (runId == "run-paused") run1Terminal.complete(dataJson)
                    if (runId == "run-approval") run2Terminal.complete(dataJson)
                }
            },
        )
        try {
            registry.startDetachedRun(runId = "run-paused", sessionId = "sess-1") {
                run1Entered.complete(Unit)
                CompletableDeferred<Unit>().await()
            }
            registry.startDetachedRun(runId = "run-approval", sessionId = "sess-2") { handle ->
                handle.awaitApproval(
                    turn = 1,
                    toolCallId = "tc-1",
                    toolName = "android_execute_actions",
                    input = buildJsonObject { put("action", "tap #1") },
                    code = "APPROVAL_REQUIRED",
                    reason = "Tap screen element",
                    risk = "high",
                    onInlineNotify = { approvalId, _ -> run2ApprovalPosted.complete(approvalId) },
                )
            }

            withTimeout(3_000L) {
                run1Entered.await()
                run2ApprovalPosted.await()
            }
            val approvalId = run2ApprovalPosted.await()
            assertEquals(2, registry.listActiveRuns().size)

            val abortedIds = registry.abortAllActiveRuns("Emergency stop activated.")
            assertEquals(setOf("run-paused", "run-approval"), abortedIds.toSet())

            val err1 = json.parseToJsonElement(withTimeout(3_000L) { run1Terminal.await() }).jsonObject
            val err2 = json.parseToJsonElement(withTimeout(3_000L) { run2Terminal.await() }).jsonObject
            for (err in listOf(err1, err2)) {
                assertEquals("RUN_ABORTED", err["code"]?.jsonPrimitive?.contentOrNull)
                assertEquals(true, err["aborted"]?.jsonPrimitive?.booleanOrNull)
            }
            assertTrue("Inline approval notification must be dismissed", approvalId in dismissedApprovals)

            // Wait briefly for invokeOnCompletion -> finishRun to clear activeRuns
            withTimeout(3_000L) {
                while (registry.listActiveRuns().isNotEmpty()) {
                    kotlinx.coroutines.delay(10L)
                }
            }
            assertTrue(registry.listActiveRuns().isEmpty())
            assertTrue(registry.abortAllActiveRuns("Second stop").isEmpty())
        } finally {
            registry.close()
        }
    }

    @Test
    fun shizukuBinderManager_passivePrivilegeLossPreservesChatRunsWhileEmergencyStopAbortsThem() = runBlocking {
        val kp = generateEcKeyPair()
        val controller = ShizukuController(
            isKeyguardLockedProvider = { false },
            hardwarePublicKeyProvider = { kp.public },
        )
        val probe = FakeProbe()
        val manager = ShizukuBinderManager(context = null, controller = controller, probe = probe)
        armController(controller, kp)

        val killCallbackHits = AtomicInteger(0)
        manager.registerKillCallback { killCallbackHits.incrementAndGet() }

        val server = LoopbackControlServer(context = null, requestedPort = 0, shizukuManager = manager)
        val runEntered = CompletableDeferred<Unit>()
        val runTerminal = CompletableDeferred<String>()
        try {
            server.runRegistry.startDetachedRun(runId = "chat-run-1", sessionId = "sess-chat") { handle ->
                runEntered.complete(Unit)
                try {
                    CompletableDeferred<Unit>().await()
                } catch (e: CancellationException) {
                    throw e
                }
            }
            withTimeout(3_000L) { runEntered.await() }
            val sub = server.runRegistry.subscribe("chat-run-1", afterSeq = 0L) { frame ->
                if (frame.event == "run_error") runTerminal.complete(frame.dataJson)
            }
            assertTrue(sub.found)

            // Passive privilege loss (e.g. Shizuku binder disconnect) must NOT abort unrelated text-only chat runs
            manager.disarmOnPrivilegeLoss("Shizuku binder disconnected.", unbind = true)
            assertFalse(controller.isArmed)
            assertEquals(1, killCallbackHits.get())
            assertEquals(1, server.runRegistry.listActiveRuns().size)
            assertFalse(runTerminal.isCompleted)

            // Re-arm and trigger explicit emergency stop -> MUST disarm and abort active runs
            armController(controller, kp)
            manager.disarmAndKillSwitch()
            assertFalse(controller.isArmed)
            assertEquals(2, killCallbackHits.get())

            val errJson = json.parseToJsonElement(withTimeout(3_000L) { runTerminal.await() }).jsonObject
            assertEquals("RUN_ABORTED", errJson["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals(true, errJson["aborted"]?.jsonPrimitive?.booleanOrNull)
            withTimeout(3_000L) {
                while (server.runRegistry.listActiveRuns().isNotEmpty()) {
                    kotlinx.coroutines.delay(10L)
                }
            }
            assertTrue(server.runRegistry.listActiveRuns().isEmpty())
            sub.unsubscribe()
        } finally {
            server.close()
        }

        // After server.close(), emergency-stop callback is unregistered and disarmAndKillSwitch remains safe
        manager.disarmAndKillSwitch()
        assertFalse(controller.isArmed)
    }

    @Test
    fun notificationAndBridgeEmergencyStopEntryPointsReportAbortedRunsIdempotently() {
        val remaining = mutableListOf("run-notif-1", "run-notif-2")
        val published = mutableListOf<Pair<String, String>>()
        var killCalls = 0

        val firstAborted = ApprovalActionReceiver.handleEmergencyStop(
            triggerKillSwitch = { killCalls += 1 },
            abortActiveRuns = {
                val snap = remaining.toList()
                remaining.clear()
                snap
            },
            publish = { event, payload -> published.add(event to payload) },
            nowMs = 12_345L,
        )
        assertEquals(listOf("run-notif-1", "run-notif-2"), firstAborted)
        assertEquals(1, killCalls)
        assertEquals(1, published.size)
        assertEquals("shizuku.emergency_stopped", published[0].first)
        val firstPayload = json.parseToJsonElement(published[0].second).jsonObject
        assertEquals(true, firstPayload["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, firstPayload["disarmed"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(
            listOf("run-notif-1", "run-notif-2"),
            firstPayload["abortedRuns"]!!.jsonArray.map { it.jsonPrimitive.content },
        )

        val secondAborted = ApprovalActionReceiver.handleEmergencyStop(
            triggerKillSwitch = { killCalls += 1 },
            abortActiveRuns = { remaining.toList() },
            publish = { event, payload -> published.add(event to payload) },
            nowMs = 12_346L,
        )
        assertTrue(secondAborted.isEmpty())
        assertEquals(2, killCalls)

        val bridgeRuns = mutableListOf("run-web-1")
        var bridgeKillCalls = 0
        val bridgeFirst = json.parseToJsonElement(
            OsmatAndroidBridge.performEmergencyStop(
                disarmAndKillSwitch = { bridgeKillCalls += 1 },
                abortActiveRuns = {
                    val snap = bridgeRuns.toList()
                    bridgeRuns.clear()
                    snap
                },
                refreshShizukuJson = { buildJsonObject { put("armed", false) } },
            ),
        ).jsonObject
        assertEquals(1, bridgeKillCalls)
        assertEquals(true, bridgeFirst["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, bridgeFirst["disarmed"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(listOf("run-web-1"), bridgeFirst["abortedRuns"]!!.jsonArray.map { it.jsonPrimitive.content })
        assertEquals(false, bridgeFirst["shizuku"]!!.jsonObject["armed"]?.jsonPrimitive?.booleanOrNull)

        val bridgeSecond = json.parseToJsonElement(
            OsmatAndroidBridge.performEmergencyStop(
                disarmAndKillSwitch = { bridgeKillCalls += 1 },
                abortActiveRuns = { bridgeRuns.toList() },
                refreshShizukuJson = { buildJsonObject { put("armed", false) } },
            ),
        ).jsonObject
        assertEquals(2, bridgeKillCalls)
        assertTrue(bridgeSecond["abortedRuns"]!!.jsonArray.isEmpty())
    }

    @Test
    fun observeScreen_whenDisarmedFailsClosedWithZeroBackendExecOrDumpCalls() = runBlocking {
        val controller = ShizukuController(isKeyguardLockedProvider = { false })
        val execCalls = AtomicInteger(0)
        val dumpCalls = AtomicInteger(0)
        val screenshotCalls = AtomicInteger(0)
        val attachedJobs = CopyOnWriteArrayList<Job?>()

        val backend = object : ShizukuStepExecutor.StepBackend {
            override fun refreshStatus() = ShizukuBinderManager.ShizukuStatusSnapshot(
                installed = true, binderAlive = true, version = 13, uid = 2000,
                privilegeMode = "adb_shell", permissionGranted = true, serviceBound = false,
                armed = controller.isArmed, armMode = controller.armMode, keyguardLocked = false,
                virtualDisplayId = null, lastError = null,
            )
            override suspend fun dumpUiXml(displayId: Int): ShizukuBinderManager.ShizukuXmlDumpResult {
                dumpCalls.incrementAndGet()
                return ShizukuBinderManager.ShizukuXmlDumpResult(xml = "<hierarchy/>")
            }
            override suspend fun captureScreenshotBytes(displayId: Int): ByteArray {
                screenshotCalls.incrementAndGet()
                return byteArrayOf(1, 2, 3)
            }
            override suspend fun exec(
                argv: List<String>,
                timeoutMs: Long,
                idempotent: Boolean,
            ): ShizukuBinderManager.ShizukuExecResult {
                execCalls.incrementAndGet()
                return ShizukuBinderManager.ShizukuExecResult(0, stdout = "")
            }
            override suspend fun setClipboardText(text: String) = false
            override fun resolveLaunchComponent(query: String) = null
            override fun displaySize(displayId: Int) = 1080 to 2400
            override fun attachStepJob(job: Job?) { attachedJobs.add(job) }
        }

        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)
        val res = executor.observeScreen(includeScreenshot = true)
        assertEquals(false, res["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("SHIZUKU_DISARMED", res["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(0, execCalls.get())
        assertEquals(0, dumpCalls.get())
        assertEquals(0, screenshotCalls.get())
        assertEquals(2, attachedJobs.size)
        assertNotNull(attachedJobs[0])
        assertEquals(null, attachedJobs[1])
    }

    @Test
    fun observeScreen_inFlightCancelsImmediatelyOnEmergencyStopAndBlocksSubsequentCalls() = runBlocking {
        val kp = generateEcKeyPair()
        val controller = ShizukuController(
            isKeyguardLockedProvider = { false },
            hardwarePublicKeyProvider = { kp.public },
        )
        val manager = ShizukuBinderManager(context = null, controller = controller, probe = FakeProbe())
        armController(controller, kp)

        val execEntered = CompletableDeferred<Unit>()
        val execCalls = AtomicInteger(0)
        val dumpCalls = AtomicInteger(0)
        val clearedJob = CompletableDeferred<Unit>()

        val backend = object : ShizukuStepExecutor.StepBackend {
            override fun refreshStatus() = manager.refreshState()
            override suspend fun dumpUiXml(displayId: Int): ShizukuBinderManager.ShizukuXmlDumpResult {
                dumpCalls.incrementAndGet()
                return ShizukuBinderManager.ShizukuXmlDumpResult(xml = "<hierarchy/>")
            }
            override suspend fun captureScreenshotBytes(displayId: Int) = ByteArray(0)
            override suspend fun exec(
                argv: List<String>,
                timeoutMs: Long,
                idempotent: Boolean,
            ): ShizukuBinderManager.ShizukuExecResult {
                execCalls.incrementAndGet()
                execEntered.complete(Unit)
                CompletableDeferred<Unit>().await()
                return ShizukuBinderManager.ShizukuExecResult(0, stdout = "")
            }
            override suspend fun setClipboardText(text: String) = false
            override fun resolveLaunchComponent(query: String) = null
            override fun displaySize(displayId: Int) = 1080 to 2400
            override fun attachStepJob(job: Job?) {
                manager.attachActiveStepJob(job)
                if (job == null && execEntered.isCompleted) clearedJob.complete(Unit)
            }
        }

        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)
        val obsDeferred = async(Dispatchers.IO) {
            executor.observeScreen(includeScreenshot = false)
        }

        withTimeout(3_000L) { execEntered.await() }
        manager.disarmAndKillSwitch()

        val cancelled = try {
            withTimeout(3_000L) { obsDeferred.await() }
            false
        } catch (_: CancellationException) {
            true
        }
        assertTrue("In-flight observeScreen must cancel immediately on emergency stop", cancelled)
        withTimeout(3_000L) { clearedJob.await() }
        assertEquals(1, execCalls.get())
        assertEquals(0, dumpCalls.get())

        val afterStop = executor.observeScreen(includeScreenshot = true)
        assertEquals(false, afterStop["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("SHIZUKU_DISARMED", afterStop["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(1, execCalls.get())
        assertEquals(0, dumpCalls.get())
    }
}
