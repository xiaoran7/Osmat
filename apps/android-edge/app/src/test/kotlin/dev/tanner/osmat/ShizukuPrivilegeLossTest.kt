package dev.tanner.osmat

import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.DeadObjectException
import android.os.IBinder
import android.os.IInterface
import android.os.RemoteException
import android.os.TransactionTooLargeException
import dev.tanner.osmat.privilege.ShizukuBinderManager
import dev.tanner.osmat.privilege.ShizukuController
import dev.tanner.osmat.privilege.ShizukuRuntimeProbe
import dev.tanner.osmat.shizuku.IShizukuShellService
import kotlinx.coroutines.Job
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import rikka.shizuku.Shizuku
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/**
 * JVM unit suite for fail-closed Shizuku privilege-loss atomic disarming across
 * binder death, service disconnect, permission denial/revocation, refreshState transitions,
 * and IPC RemoteException / DeadObjectException paths.
 *
 * Author: Tanner
 */
class ShizukuPrivilegeLossTest {

    private fun generateEcKeyPair(): KeyPair = KeyPairGenerator.getInstance("EC").apply {
        initialize(ECGenParameterSpec("secp256r1"))
    }.generateKeyPair()

    private fun signHex(kp: KeyPair, payload: ByteArray): String =
        Signature.getInstance("SHA256withECDSA").run {
            initSign(kp.private)
            update(payload)
            sign()
        }.joinToString("") { "%02x".format(it) }

    private fun armWithKey(controller: ShizukuController, kp: KeyPair) {
        val ch = controller.issueArmChallenge()
        assertTrue(controller.armWithSignature(signHex(kp, ch.challengeBytes)))
        assertTrue(controller.isArmed)
    }

    private class FakeShellServiceBinder : IShizukuShellService.Stub() {
        var alive = true
        var deathRecipient: IBinder.DeathRecipient? = null
        var execCalls = 0
        var screencapCalls = 0
        var dumpCalls = 0
        var clipboardCalls = 0
        var execBehavior: () -> String = { """{"exitCode":0,"stdout":"ok"}""" }
        var screencapBehavior: () -> ByteArray = { byteArrayOf(1, 2, 3) }
        var dumpBehavior: () -> ByteArray = { ByteArray(0) }
        var clipboardBehavior: () -> Boolean = { true }

        override fun queryLocalInterface(descriptor: String): IInterface = this
        override fun isBinderAlive(): Boolean = alive
        override fun linkToDeath(recipient: IBinder.DeathRecipient, flags: Int) { deathRecipient = recipient }
        override fun unlinkToDeath(recipient: IBinder.DeathRecipient, flags: Int): Boolean {
            if (deathRecipient === recipient) deathRecipient = null
            return true
        }
        override fun destroy() { alive = false }
        override fun exec(argv: Array<out String>?, timeoutMs: Long): String { execCalls++; return execBehavior() }
        override fun screencap(displayId: Int): ByteArray { screencapCalls++; return screencapBehavior() }
        override fun dumpCompactUiXmlGzip(displayId: Int): ByteArray { dumpCalls++; return dumpBehavior() }
        override fun setClipboardText(text: String?): Boolean { clipboardCalls++; return clipboardBehavior() }
    }

    private class FakeShizukuRuntimeProbe(
        var installed: Boolean = true,
        var binderAlive: Boolean = true,
        var permissionGranted: Boolean = true,
        var binderFactory: () -> FakeShellServiceBinder = { FakeShellServiceBinder() },
    ) : ShizukuRuntimeProbe {
        var unbindCount = 0
        var lastConnection: ServiceConnection? = null
        var lastBinder: FakeShellServiceBinder? = null
        var bindBehavior: ((ServiceConnection) -> Boolean)? = null
        var onBinderDead: Shizuku.OnBinderDeadListener? = null
        var onPermissionResult: Shizuku.OnRequestPermissionResultListener? = null

        override fun isPackageInstalled(): Boolean = installed
        override fun pingBinder(): Boolean = binderAlive
        override fun getVersion(): Int = 13
        override fun getUid(): Int = 2000
        override fun isPreV11(): Boolean = false
        override fun checkSelfPermission(): Int =
            if (permissionGranted) PackageManager.PERMISSION_GRANTED else PackageManager.PERMISSION_DENIED
        override fun requestPermission(requestCode: Int) {}
        override fun unbindUserService(args: Shizuku.UserServiceArgs?, connection: ServiceConnection, remove: Boolean) { unbindCount++ }
        override fun bindUserService(args: Shizuku.UserServiceArgs?, connection: ServiceConnection): Boolean {
            lastConnection = connection
            bindBehavior?.let { return it(connection) }
            val binder = binderFactory().also { lastBinder = it }
            connection.onServiceConnected(null, binder)
            return true
        }
        override fun registerListeners(
            onBinderReceived: Shizuku.OnBinderReceivedListener,
            onBinderDead: Shizuku.OnBinderDeadListener,
            onPermissionResult: Shizuku.OnRequestPermissionResultListener,
        ) {
            this.onBinderDead = onBinderDead
            this.onPermissionResult = onPermissionResult
        }
    }

    @Test
    fun disarmsCancelsKillsAndUnbindsOnBinderDeathDisconnectAndPermissionDenial() = runTest {
        val kp = generateEcKeyPair()
        val probe = FakeShizukuRuntimeProbe()
        val controller = ShizukuController(hardwarePublicKeyProvider = { kp.public })
        val manager = ShizukuBinderManager(context = null, controller = controller, probe = probe)
        var killCount = 0
        manager.registerKillCallback { killCount++ }

        suspend fun armBindAndAttach(): Job {
            armWithKey(controller, kp)
            assertTrue(manager.execAllowlisted(listOf("uname", "-a")).ok)
            return Job().also { manager.attachActiveStepJob(it) }
        }

        // 1. binderDeadListener disarms, cancels activeStepJob, runs killCallbacks, and unbinds
        val job1 = armBindAndAttach()
        probe.binderAlive = false
        probe.onBinderDead!!.onBinderDead()
        assertFalse(controller.isArmed); assertTrue(job1.isCancelled)
        assertEquals(1, killCount); assertEquals(1, probe.unbindCount)
        assertFalse(manager.refreshState().armed); assertFalse(manager.refreshState().serviceBound)

        // 2. IBinder.DeathRecipient performs full atomic teardown
        probe.binderAlive = true
        val job2 = armBindAndAttach()
        probe.lastBinder!!.deathRecipient!!.binderDied()
        assertFalse(controller.isArmed); assertTrue(job2.isCancelled)
        assertEquals(2, killCount); assertEquals(2, probe.unbindCount)
        assertFalse(manager.refreshState().armed)

        // 3. ServiceConnection.onServiceDisconnected performs full atomic teardown
        val job3 = armBindAndAttach()
        probe.lastConnection!!.onServiceDisconnected(null)
        assertFalse(controller.isArmed); assertTrue(job3.isCancelled)
        assertEquals(3, killCount); assertEquals(3, probe.unbindCount)
        assertFalse(manager.refreshState().armed)

        // 4. Permission denial disarms, cancels, kills, unbinds, and reports permissionGranted = false
        val job4 = armBindAndAttach()
        probe.permissionGranted = false
        probe.onPermissionResult!!.onRequestPermissionResult(ShizukuBinderManager.REQ_CODE_SHIZUKU, PackageManager.PERMISSION_DENIED)
        assertFalse(controller.isArmed); assertTrue(job4.isCancelled)
        assertEquals(4, killCount); assertEquals(4, probe.unbindCount)
        val deniedSnap = manager.refreshState()
        assertFalse(deniedSnap.armed); assertFalse(deniedSnap.permissionGranted); assertFalse(deniedSnap.serviceBound)
    }

    @Test
    fun disarmsOnRefreshStateTransitionsOfflineArmedStateAndIpcExceptionsWithoutRetry() = runTest {
        val kp = generateEcKeyPair()
        val probe = FakeShizukuRuntimeProbe()
        val controller = ShizukuController(hardwarePublicKeyProvider = { kp.public })
        val manager = ShizukuBinderManager(context = null, controller = controller, probe = probe)
        var killCount = 0
        manager.registerKillCallback { killCount++ }

        // 1. refreshState detects granted -> !granted revocation
        armWithKey(controller, kp)
        assertTrue(manager.execAllowlisted(listOf("uname", "-a")).ok)
        val jobRevoke = Job().also { manager.attachActiveStepJob(it) }
        probe.permissionGranted = false
        val revokedSnap = manager.refreshState()
        assertFalse(revokedSnap.armed); assertFalse(revokedSnap.permissionGranted); assertFalse(revokedSnap.serviceBound)
        assertFalse(controller.isArmed); assertTrue(jobRevoke.isCancelled)
        assertEquals(1, killCount); assertEquals(1, probe.unbindCount)

        // 2. refreshState detects alive -> dead binder transition
        probe.permissionGranted = true
        assertTrue(manager.refreshState().permissionGranted)
        armWithKey(controller, kp)
        assertTrue(manager.execAllowlisted(listOf("uname", "-a")).ok)
        val jobDead = Job().also { manager.attachActiveStepJob(it) }
        probe.binderAlive = false
        val deadSnap = manager.refreshState()
        assertFalse(deadSnap.armed); assertFalse(deadSnap.binderAlive)
        assertFalse(controller.isArmed); assertTrue(jobDead.isCancelled)
        assertEquals(2, killCount); assertEquals(2, probe.unbindCount)

        // 3. refreshState disarms when binderAlive && !granted while armed
        val noPermCtrl = ShizukuController(hardwarePublicKeyProvider = { kp.public })
        val noPermMgr = ShizukuBinderManager(context = null, controller = noPermCtrl, probe = FakeShizukuRuntimeProbe(binderAlive = true, permissionGranted = false))
        armWithKey(noPermCtrl, kp)
        val jobNoPerm = Job().also { noPermMgr.attachActiveStepJob(it) }
        assertFalse(noPermMgr.refreshState().armed); assertFalse(noPermCtrl.isArmed); assertTrue(jobNoPerm.isCancelled)

        // 4. refreshState fail-closes armed state even when !binderAlive && !wasBinderAlive
        val offlineCtrl = ShizukuController(hardwarePublicKeyProvider = { kp.public })
        val offlineMgr = ShizukuBinderManager(context = null, controller = offlineCtrl, probe = FakeShizukuRuntimeProbe(installed = false, binderAlive = false, permissionGranted = false))
        var offlineKills = 0
        offlineMgr.registerKillCallback { offlineKills++ }
        armWithKey(offlineCtrl, kp)
        val jobOffline = Job().also { offlineMgr.attachActiveStepJob(it) }
        assertFalse(offlineMgr.refreshState().armed)
        assertFalse(offlineCtrl.isArmed)
        assertTrue(jobOffline.isCancelled)
        assertEquals(1, offlineKills)

        // 5. DeadObjectException & RemoteException in execAllowlisted/screencap/dumpCompactUiXml disarm without retry
        probe.binderAlive = true; probe.permissionGranted = true
        val deadExecBinder = FakeShellServiceBinder().apply { execBehavior = { throw DeadObjectException("dead") } }
        probe.binderFactory = { deadExecBinder }
        armWithKey(controller, kp)
        val jobExecDead = Job().also { manager.attachActiveStepJob(it) }
        assertEquals("BINDER_DEAD", manager.execAllowlisted(listOf("uname", "-a"), idempotent = true).binderError)
        assertEquals(1, deadExecBinder.execCalls); assertFalse(controller.isArmed); assertTrue(jobExecDead.isCancelled)

        val remoteExecBinder = FakeShellServiceBinder().apply { execBehavior = { throw RemoteException("remote") } }
        probe.binderFactory = { remoteExecBinder }
        armWithKey(controller, kp)
        val jobExecRemote = Job().also { manager.attachActiveStepJob(it) }
        assertEquals("REMOTE_ERROR", manager.execAllowlisted(listOf("uname", "-a"), idempotent = true).binderError)
        assertEquals(1, remoteExecBinder.execCalls); assertFalse(controller.isArmed); assertTrue(jobExecRemote.isCancelled)

        val deadCapBinder = FakeShellServiceBinder().apply { screencapBehavior = { throw DeadObjectException("cap") } }
        probe.binderFactory = { deadCapBinder }
        armWithKey(controller, kp)
        val jobCap = Job().also { manager.attachActiveStepJob(it) }
        assertTrue(manager.screencap().isEmpty())
        assertEquals(1, deadCapBinder.screencapCalls); assertFalse(controller.isArmed); assertTrue(jobCap.isCancelled)

        val remoteDumpBinder = FakeShellServiceBinder().apply { dumpBehavior = { throw RemoteException("dump") } }
        probe.binderFactory = { remoteDumpBinder }
        armWithKey(controller, kp)
        val jobDump = Job().also { manager.attachActiveStepJob(it) }
        assertEquals("REMOTE_ERROR", manager.dumpCompactUiXml().error)
        assertEquals(1, remoteDumpBinder.dumpCalls); assertFalse(controller.isArmed); assertTrue(jobDump.isCancelled)
    }

    @Test
    fun disarmsCancelsKillsAndUnbindsOnSetClipboardTextIpcExceptionsWithoutRetry() = runTest {
        val kp = generateEcKeyPair()
        val probe = FakeShizukuRuntimeProbe()
        val controller = ShizukuController(hardwarePublicKeyProvider = { kp.public })
        val manager = ShizukuBinderManager(context = null, controller = controller, probe = probe)
        var killCount = 0
        manager.registerKillCallback { killCount++ }

        val deadClipBinder = FakeShellServiceBinder().apply { clipboardBehavior = { throw DeadObjectException("clip dead") } }
        probe.binderFactory = { deadClipBinder }
        armWithKey(controller, kp)
        val jobDead = Job().also { manager.attachActiveStepJob(it) }
        assertFalse(manager.setClipboardText("你好世界"))
        assertEquals(1, deadClipBinder.clipboardCalls)
        assertFalse(controller.isArmed)
        assertTrue(jobDead.isCancelled)
        assertEquals(1, killCount)
        assertEquals(1, probe.unbindCount)
        assertFalse(manager.refreshState().armed)
        assertFalse(manager.refreshState().serviceBound)

        val remoteClipBinder = FakeShellServiceBinder().apply { clipboardBehavior = { throw RemoteException("clip remote") } }
        probe.binderFactory = { remoteClipBinder }
        armWithKey(controller, kp)
        val jobRemote = Job().also { manager.attachActiveStepJob(it) }
        assertFalse(manager.setClipboardText("测试剪贴板"))
        assertEquals(1, remoteClipBinder.clipboardCalls)
        assertFalse(controller.isArmed)
        assertTrue(jobRemote.isCancelled)
        assertEquals(2, killCount)
        assertEquals(2, probe.unbindCount)
        assertFalse(manager.refreshState().armed)
        assertFalse(manager.refreshState().serviceBound)
    }

    @Test
    fun transactionTooLargeReturnsRecoverableErrorsWithoutDisarmingOrUnbinding() = runTest {
        val kp = generateEcKeyPair()
        val tooLargeBinder = FakeShellServiceBinder().apply {
            execBehavior = { throw TransactionTooLargeException("exec too large") }
            screencapBehavior = { throw TransactionTooLargeException("screencap too large") }
            dumpBehavior = { throw TransactionTooLargeException("dump too large") }
            clipboardBehavior = { throw TransactionTooLargeException("clipboard too large") }
        }
        val probe = FakeShizukuRuntimeProbe(binderFactory = { tooLargeBinder })
        val controller = ShizukuController(hardwarePublicKeyProvider = { kp.public })
        val manager = ShizukuBinderManager(context = null, controller = controller, probe = probe)
        var killCount = 0
        manager.registerKillCallback { killCount++ }

        armWithKey(controller, kp)
        val activeJob = Job().also { manager.attachActiveStepJob(it) }

        val execRes = manager.execAllowlisted(listOf("uname", "-a"))
        assertEquals(-1, execRes.exitCode)
        assertEquals("Binder payload too large", execRes.stderr)
        assertEquals("TRANSACTION_TOO_LARGE", execRes.binderError)
        assertEquals(1, tooLargeBinder.execCalls)

        val capBytes = manager.screencap()
        assertTrue(capBytes.isEmpty())
        assertEquals(1, tooLargeBinder.screencapCalls)

        val dumpRes = manager.dumpCompactUiXml()
        assertFalse(dumpRes.ok)
        assertEquals("TRANSACTION_TOO_LARGE", dumpRes.error)
        assertEquals(1, tooLargeBinder.dumpCalls)

        val clipOk = manager.setClipboardText("oversized payload")
        assertFalse(clipOk)
        assertEquals(1, tooLargeBinder.clipboardCalls)

        assertTrue(controller.isArmed)
        assertTrue(activeJob.isActive)
        assertFalse(activeJob.isCancelled)
        assertEquals(0, killCount)
        assertEquals(0, probe.unbindCount)
    }

    @Test
    fun armWithSignatureRejectsUnreadyStatesBeforeMutatingController() {
        val kp = generateEcKeyPair()
        var keyguardLocked = false
        val probe = FakeShizukuRuntimeProbe(installed = true, binderAlive = false, permissionGranted = false)
        val controller = ShizukuController(
            isKeyguardLockedProvider = { keyguardLocked },
            hardwarePublicKeyProvider = { kp.public },
        )
        val manager = ShizukuBinderManager(context = null, controller = controller, probe = probe)

        val challenge = controller.issueArmChallenge()
        val validSigHex = signHex(kp, challenge.challengeBytes)

        // 1. Dead binder -> SHIZUKU_NOT_RUNNING without consuming pending challenge
        val deadRes = manager.armWithSignature(validSigHex)
        assertFalse(deadRes.ok); assertFalse(deadRes.armed); assertFalse(deadRes.snapshot.armed)
        assertEquals("SHIZUKU_NOT_RUNNING", deadRes.code)
        assertFalse(controller.isArmed)

        // 2. Missing permission -> SHIZUKU_PERMISSION_NEEDED without consuming pending challenge
        probe.binderAlive = true
        val noPermRes = manager.armWithSignature(validSigHex)
        assertFalse(noPermRes.ok); assertFalse(noPermRes.armed); assertFalse(noPermRes.snapshot.armed)
        assertEquals("SHIZUKU_PERMISSION_NEEDED", noPermRes.code)
        assertFalse(controller.isArmed)

        // 3. Keyguard locked -> USER_UNLOCK_REQUIRED without consuming pending challenge
        probe.permissionGranted = true
        keyguardLocked = true
        val lockedRes = manager.armWithSignature(validSigHex)
        assertFalse(lockedRes.ok); assertFalse(lockedRes.armed); assertFalse(lockedRes.snapshot.armed)
        assertEquals("USER_UNLOCK_REQUIRED", lockedRes.code)
        assertFalse(controller.isArmed)

        // 4. Once ready, the still-unconsumed challenge succeeds and armed matches snapshot.armed
        keyguardLocked = false
        val readyRes = manager.armWithSignature(validSigHex)
        assertTrue(readyRes.ok); assertTrue(readyRes.armed); assertTrue(readyRes.snapshot.armed)
        assertTrue(controller.isArmed)

        // 5. Invalid signature when ready -> INVALID_ECDSA_SIGNATURE
        controller.disarm()
        controller.issueArmChallenge()
        val badSigRes = manager.armWithSignature("0123456789abcdef".repeat(4))
        assertFalse(badSigRes.ok); assertFalse(badSigRes.armed); assertFalse(badSigRes.snapshot.armed)
        assertEquals("INVALID_ECDSA_SIGNATURE", badSigRes.code)
        assertFalse(controller.isArmed)
    }

    @Test
    fun staleDisconnectAndStaleBinderDeathDoNotDisarmHealthySessionWhileActiveDisconnectDoes() = runTest {
        val kp = generateEcKeyPair()
        val probe = FakeShizukuRuntimeProbe()
        val controller = ShizukuController(hardwarePublicKeyProvider = { kp.public })
        val manager = ShizukuBinderManager(context = null, controller = controller, probe = probe)
        var killCount = 0
        manager.registerKillCallback { killCount++ }

        // 1. Timed-out bind leaves a stale ServiceConnection
        probe.bindBehavior = { true }
        assertNull(manager.bindServiceSuspend(timeoutMs = 20L))
        val staleConnection = probe.lastConnection!!
        assertEquals(1, probe.unbindCount)

        // 2. Subsequent healthy bind + armed session
        probe.bindBehavior = null
        armWithKey(controller, kp)
        assertNotNull(manager.bindServiceSuspend())
        val firstHealthyBinder = probe.lastBinder!!
        val firstDeathRecipient = firstHealthyBinder.deathRecipient!!
        val activeJob = Job().also { manager.attachActiveStepJob(it) }
        val unbindsBeforeStale = probe.unbindCount

        // 3. Delayed onServiceDisconnected from timed-out bind leaves healthy armed session intact
        staleConnection.onServiceDisconnected(null)
        assertTrue(controller.isArmed)
        assertFalse(activeJob.isCancelled)
        assertEquals(0, killCount)
        assertEquals(unbindsBeforeStale, probe.unbindCount)
        assertTrue(manager.refreshState().serviceBound)

        // 4. Rebind after first binder goes dead; stale DeathRecipient from old binder is ignored
        firstHealthyBinder.alive = false
        assertNotNull(manager.bindServiceSuspend())
        val currentConnection = probe.lastConnection!!
        val unbindsBeforeStaleDeath = probe.unbindCount
        firstDeathRecipient.binderDied()
        assertTrue(controller.isArmed)
        assertFalse(activeJob.isCancelled)
        assertEquals(0, killCount)
        assertEquals(unbindsBeforeStaleDeath, probe.unbindCount)

        // 5. Active connection disconnect still disarms, cancels job, runs killCallbacks, and unbinds
        currentConnection.onServiceDisconnected(null)
        assertFalse(controller.isArmed)
        assertTrue(activeJob.isCancelled)
        assertEquals(1, killCount)
        assertEquals(unbindsBeforeStaleDeath + 1, probe.unbindCount)
    }

    @Test
    fun pendingConnectionDisconnectClearsPendingBindWithoutDisarming() = runTest {
        val kp = generateEcKeyPair()
        val probe = FakeShizukuRuntimeProbe()
        val controller = ShizukuController(hardwarePublicKeyProvider = { kp.public })
        val manager = ShizukuBinderManager(context = null, controller = controller, probe = probe)
        var killCount = 0
        manager.registerKillCallback { killCount++ }

        armWithKey(controller, kp)
        val activeJob = Job().also { manager.attachActiveStepJob(it) }
        probe.bindBehavior = { conn ->
            conn.onServiceDisconnected(null)
            true
        }
        assertNull(manager.bindServiceSuspend(timeoutMs = 100L))
        assertTrue(controller.isArmed)
        assertFalse(activeJob.isCancelled)
        assertEquals(0, killCount)
    }

    @Test
    fun armWithSignatureEnforcesSingleUseChallengeTtlAndPresence() {
        val kp = generateEcKeyPair()
        var nowMs = 10_000L
        val controller = ShizukuController(
            hardwarePublicKeyProvider = { kp.public },
            clockMs = { nowMs },
        )

        // 1. Missing pending challenge -> rejected
        val dummySig = signHex(kp, "osmat.approval.v1|action=arm_shizuku|target=t|nonce=n|ts=1".toByteArray())
        assertFalse(controller.armWithSignature(dummySig))
        assertFalse(controller.isArmed)

        // 2. Single-use challenge succeeds once, then replay after disarm() is rejected
        val ch1 = controller.issueArmChallenge("shizuku_controller")
        val sig1 = signHex(kp, ch1.challengeBytes)
        assertTrue(controller.armWithSignature(sig1))
        assertTrue(controller.isArmed)
        controller.disarm()
        assertFalse(controller.isArmed)
        assertFalse(controller.armWithSignature(sig1))
        assertFalse(controller.isArmed)

        // 3. Expired challenge (> 120s) is rejected
        val ch2 = controller.issueArmChallenge("shizuku_controller")
        val sig2 = signHex(kp, ch2.challengeBytes)
        nowMs += 120_001L
        assertFalse(controller.armWithSignature(sig2))
        assertFalse(controller.isArmed)

        // 4. Fresh challenge at exact 120s boundary is accepted
        val ch3 = controller.issueArmChallenge("shizuku_controller")
        val sig3 = signHex(kp, ch3.challengeBytes)
        nowMs += 120_000L
        assertTrue(controller.armWithSignature(sig3))
        assertTrue(controller.isArmed)
    }

    @Test
    fun throwingKeyguardProviderFailsClosedAndBlocksArming() {
        val kp = generateEcKeyPair()
        val probe = FakeShizukuRuntimeProbe(installed = true, binderAlive = true, permissionGranted = true)
        val controller = ShizukuController(
            isKeyguardLockedProvider = { throw SecurityException("keyguard unavailable") },
            hardwarePublicKeyProvider = { kp.public },
        )
        val manager = ShizukuBinderManager(context = null, controller = controller, probe = probe)

        assertTrue(controller.isKeyguardLocked())
        val ch = controller.issueArmChallenge()
        val res = manager.armWithSignature(signHex(kp, ch.challengeBytes))
        assertFalse(res.ok)
        assertFalse(res.armed)
        assertFalse(res.snapshot.armed)
        assertEquals("USER_UNLOCK_REQUIRED", res.code)
        assertFalse(controller.isArmed)
    }

    @Test
    fun permissionRevokedDuringOnServiceConnectedReturnsNullWithoutRpcOrTimeoutOverwrite() = runTest {
        val kp = generateEcKeyPair()
        val probe = FakeShizukuRuntimeProbe()
        val controller = ShizukuController(hardwarePublicKeyProvider = { kp.public })
        val manager = ShizukuBinderManager(context = null, controller = controller, probe = probe)

        // 1. Direct bindServiceSuspend returns null and preserves revocation reason with single unbind
        armWithKey(controller, kp)
        val binderForBind = FakeShellServiceBinder()
        probe.bindBehavior = { conn ->
            probe.permissionGranted = false
            conn.onServiceConnected(null, binderForBind)
            true
        }
        assertNull(manager.bindServiceSuspend())
        assertFalse(controller.isArmed)
        assertEquals(1, probe.unbindCount)
        assertEquals("Shizuku permission revoked.", manager.refreshState().lastError)

        // 2. execAllowlisted executes zero RPCs on the revoked binder and preserves revocation reason
        probe.permissionGranted = true
        probe.unbindCount = 0
        assertTrue(manager.refreshState().permissionGranted)
        armWithKey(controller, kp)
        val revokedBinder = FakeShellServiceBinder()
        probe.bindBehavior = { conn ->
            probe.permissionGranted = false
            conn.onServiceConnected(null, revokedBinder)
            true
        }
        val execRes = manager.execAllowlisted(listOf("uname", "-a"))
        assertFalse(execRes.ok)
        assertEquals("SHIZUKU_PERMISSION_NEEDED", execRes.binderError)
        assertEquals("Shizuku permission revoked.", execRes.stderr)
        assertEquals(0, revokedBinder.execCalls)
        assertFalse(controller.isArmed)
        assertEquals(1, probe.unbindCount)
        assertEquals("Shizuku permission revoked.", manager.refreshState().lastError)
    }

    @Test
    fun binderLostDuringOnServiceConnectedReturnsNullWithoutRpcOrTimeoutOverwrite() = runTest {
        val kp = generateEcKeyPair()
        val probe = FakeShizukuRuntimeProbe()
        val controller = ShizukuController(hardwarePublicKeyProvider = { kp.public })
        val manager = ShizukuBinderManager(context = null, controller = controller, probe = probe)

        // 1. Direct bindServiceSuspend returns null and preserves disconnect reason with single unbind
        armWithKey(controller, kp)
        val binderForBind = FakeShellServiceBinder()
        probe.bindBehavior = { conn ->
            probe.binderAlive = false
            conn.onServiceConnected(null, binderForBind)
            true
        }
        assertNull(manager.bindServiceSuspend())
        assertFalse(controller.isArmed)
        assertEquals(1, probe.unbindCount)
        assertEquals("Shizuku binder disconnected.", manager.refreshState().lastError)

        // 2. execAllowlisted executes zero RPCs on the dead binder and preserves disconnect reason
        probe.binderAlive = true
        probe.unbindCount = 0
        assertTrue(manager.refreshState().binderAlive)
        armWithKey(controller, kp)
        val deadBinder = FakeShellServiceBinder()
        probe.bindBehavior = { conn ->
            probe.binderAlive = false
            conn.onServiceConnected(null, deadBinder)
            true
        }
        val execRes = manager.execAllowlisted(listOf("uname", "-a"))
        assertFalse(execRes.ok)
        assertEquals("SHIZUKU_NOT_RUNNING", execRes.binderError)
        assertEquals("Shizuku binder disconnected.", execRes.stderr)
        assertEquals(0, deadBinder.execCalls)
        assertFalse(controller.isArmed)
        assertEquals(1, probe.unbindCount)
        assertEquals("Shizuku binder disconnected.", manager.refreshState().lastError)
    }
}
