package dev.tanner.osmat

import android.content.ServiceConnection
import android.content.pm.PackageManager
import dev.tanner.osmat.privilege.ShizukuBinderManager
import dev.tanner.osmat.privilege.ShizukuController
import dev.tanner.osmat.privilege.ShizukuDisplayInspector
import dev.tanner.osmat.privilege.ShizukuRuntimeProbe
import dev.tanner.osmat.privilege.ShizukuShellUserService
import dev.tanner.osmat.privilege.ShizukuStepExecutor
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import rikka.shizuku.Shizuku
import java.io.ByteArrayInputStream
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/**
 * Regression tests for display section boundary tracking in [ShizukuDisplayInspector],
 * streaming filter boundary preservation via [ShizukuShellUserService.drainStreamBounded],
 * VirtualDisplay fail-closed verification, and cross-display [CashierHardFence] isolation.
 *
 * Author: Tanner
 */
class ShizukuDisplayInspectorTest {

    private fun armedController(): ShizukuController {
        val kp: KeyPair = KeyPairGenerator.getInstance("EC").apply {
            initialize(ECGenParameterSpec("secp256r1"))
        }.generateKeyPair()
        val controller = ShizukuController(hardwarePublicKeyProvider = { kp.public })
        val challenge = controller.issueArmChallenge()
        val sig = Signature.getInstance("SHA256withECDSA").run {
            initSign(kp.private)
            update(challenge.challengeBytes)
            sign()
        }.joinToString("") { "%02x".format(it) }
        assertTrue(controller.armWithSignature(sig))
        return controller
    }

    private fun stubBinderManager(): ShizukuBinderManager {
        val probe = object : ShizukuRuntimeProbe {
            override fun isPackageInstalled() = true
            override fun pingBinder() = false
            override fun getVersion() = 13
            override fun getUid() = 2000
            override fun isPreV11() = false
            override fun checkSelfPermission() = PackageManager.PERMISSION_DENIED
            override fun requestPermission(requestCode: Int) {}
            override fun bindUserService(args: Shizuku.UserServiceArgs?, connection: ServiceConnection) = false
            override fun unbindUserService(args: Shizuku.UserServiceArgs?, connection: ServiceConnection, remove: Boolean) {}
            override fun registerListeners(
                onBinderReceived: Shizuku.OnBinderReceivedListener,
                onBinderDead: Shizuku.OnBinderDeadListener,
                onPermissionResult: Shizuku.OnRequestPermissionResultListener,
            ) {}
        }
        return ShizukuBinderManager(context = null, probe = probe)
    }

    private fun fakeBackend(
        controller: ShizukuController,
        activeDisplay: () -> Int? = { null },
        xmlProvider: () -> ShizukuBinderManager.ShizukuXmlDumpResult = {
            ShizukuBinderManager.ShizukuXmlDumpResult(
                xml = """<hierarchy><node text="首页" class="android.widget.TextView" package="com.example.reader" enabled="true" bounds="[0,0][400,200]" /></hierarchy>""",
            )
        },
        onExec: (List<String>) -> ShizukuBinderManager.ShizukuExecResult,
    ): ShizukuStepExecutor.StepBackend = object : ShizukuStepExecutor.StepBackend {
        override fun refreshStatus() = ShizukuBinderManager.ShizukuStatusSnapshot(
            installed = true,
            binderAlive = true,
            version = 13,
            uid = 2000,
            privilegeMode = "adb_shell",
            permissionGranted = true,
            serviceBound = true,
            armed = controller.isArmed,
            armMode = controller.armMode,
            keyguardLocked = false,
            virtualDisplayId = activeDisplay(),
            lastError = null,
        )

        override suspend fun dumpUiXml(displayId: Int) = xmlProvider()
        override suspend fun captureScreenshotBytes(displayId: Int) = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0x01, 0x02)
        override suspend fun exec(argv: List<String>, timeoutMs: Long, idempotent: Boolean) = onExec(argv)
        override suspend fun setClipboardText(text: String) = true
        override fun resolveLaunchComponent(query: String) = "com.example.reader" to "com.example.reader/.ReaderActivity"
        override fun displaySize(displayId: Int) = if (displayId > 0) 720 to 1280 else 1080 to 2400
        override fun activeDisplayId(): Int? = activeDisplay()
    }

    private fun filterThroughStream(rawDump: String): ShizukuBinderManager.ShizukuExecResult {
        val drained = ShizukuShellUserService.drainStreamBounded(
            stream = ByteArrayInputStream(rawDump.toByteArray(Charsets.UTF_8)),
            maxBytes = ShizukuShellUserService.MAX_STREAM_BYTES,
            lineFilter = ShizukuDisplayInspector::isActivityDumpRelevantLine,
        )
        assertFalse("Filtered dump must not truncate", drained.truncated)
        val rawJson = ShizukuShellUserService.encodeExecResult(exitCode = 0, stdout = drained)
        return stubBinderManager().parseExecJson(rawJson)
    }

    @Test
    fun parseVisibleComponents_resetsDisplayOnTrailingUnindentedGlobalSectionsWhileKeepingIndentedDisplayLines() {
        val dumpsys = """
            ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)
            Display #0 (activities from top to bottom):
              Resumed activities in task display areas (from top to bottom):
                ResumedActivity: ActivityRecord{d0 u0 com.taobao.taobao/.TBMainActivity t10}

            Display #2 (activities from top to bottom):

              Resumed activities in task display areas (from top to bottom):
                ResumedActivity: ActivityRecord{d2 u0 com.example.reader/.ReaderActivity t20}

            Resumed activities in task display areas (from top to bottom):
              ResumedActivity: ActivityRecord{g1 u0 com.eg.android.AlipayGphone/.AlipayLogin t42}
            topResumedActivity=ActivityRecord{g2 u0 com.taobao.taobao/.TBMainActivity t10}
            mFocusedApp=ActivityRecord{g3 u0 com.tencent.mm/.plugin.wallet_index.ui.WalletBrandUI t43}
        """.trimIndent()

        val filtered = filterThroughStream(dumpsys)
        for (source in listOf(dumpsys, filtered.stdout)) {
            assertEquals(
                listOf("com.taobao.taobao" to "com.taobao.taobao/com.taobao.taobao.TBMainActivity"),
                ShizukuDisplayInspector.parseVisibleComponentsForDisplay(source, 0),
            )
            assertEquals(
                listOf("com.example.reader" to "com.example.reader/com.example.reader.ReaderActivity"),
                ShizukuDisplayInspector.parseVisibleComponentsForDisplay(source, 2),
            )
        }
    }

    @Test
    fun parseVisibleComponents_resetsDisplayOnIndentedSupervisorHeadersAndSiblingIndent() {
        val headers = listOf(
            "KeyguardController:",
            "LockTaskController:",
            "ActivityTaskSupervisor:",
            "mGlobalConfiguration={1.0 460mcc00mnc zh_CN}",
            "mTopFocusedDisplayId=0",
            "FocusedDisplay: Display #0",
        )
        for (header in headers) {
            val dumpsys = """
                Display #0 (activities from top to bottom):
                  topResumedActivity=ActivityRecord{d0 u0 com.taobao.taobao/.TBMainActivity t10}
                Display #2 (activities from top to bottom):
                  ResumedActivity: ActivityRecord{d2 u0 com.example.reader/.ReaderActivity t20}
                  $header
                    topResumedActivity=ActivityRecord{g1 u0 com.eg.android.AlipayGphone/.AlipayLogin t42}
                    mFocusedApp=ActivityRecord{g2 u0 com.tencent.mm/.plugin.wallet_index.ui.WalletBrandUI t43}
            """.trimIndent()

            val filtered = filterThroughStream(dumpsys)
            for (source in listOf(dumpsys, filtered.stdout)) {
                assertEquals(
                    "Supervisor boundary '$header' must terminate Display #2",
                    listOf("com.example.reader" to "com.example.reader/com.example.reader.ReaderActivity"),
                    ShizukuDisplayInspector.parseVisibleComponentsForDisplay(source, 2),
                )
            }
        }

        // Indented Display #2 (2 spaces) must also reset when a sibling section returns to indent 2.
        val indentedDisplayDump = """
            RootWindowContainer:
              Display #2 (activities from top to bottom):
                ResumedActivity: ActivityRecord{d2 u0 com.example.reader/.ReaderActivity t20}
              Resumed activities in task display areas (from top to bottom):
                ResumedActivity: ActivityRecord{g1 u0 com.eg.android.AlipayGphone/.AlipayLogin t42}
        """.trimIndent()
        assertEquals(
            listOf("com.example.reader" to "com.example.reader/com.example.reader.ReaderActivity"),
            ShizukuDisplayInspector.parseVisibleComponentsForDisplay(indentedDisplayDump, 2),
        )
    }

    @Test
    fun streamFilter_preservesBoundariesAndStaysCompactOnOver512KiBMultiDisplayDump() {
        val rawDump = buildString(620 * 1024) {
            appendLine("ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)")
            appendLine("Display #0 (activities from top to bottom):")
            for (i in 1..4200) {
                appendLine("  * Hist #$i: ActivityRecord{h$i u0 com.example.history/.DetailActivity$i t$i} state=STOPPED visible=false config={1.0 460mcc00mnc zh_CN ldltr sw411dp w411dp h891dp}")
            }
            appendLine("  ResumedActivity: ActivityRecord{d0 u0 com.eg.android.AlipayGphone/.AlipayLogin t42}")
            appendLine("Display #2 (activities from top to bottom):")
            appendLine("  ResumedActivity: ActivityRecord{d2 u0 com.example.reader/.ReaderActivity t88}")
            appendLine("  KeyguardController:")
            appendLine("    mKeyguardShowing=false")
            appendLine("  mTopFocusedDisplayId=0")
            appendLine("Resumed activities in task display areas (from top to bottom):")
            appendLine("  ResumedActivity: ActivityRecord{g1 u0 com.eg.android.AlipayGphone/.AlipayLogin t42}")
            appendLine("topResumedActivity=ActivityRecord{g2 u0 com.eg.android.AlipayGphone/.AlipayLogin t42}")
            appendLine("mFocusedApp=ActivityRecord{g2 u0 com.eg.android.AlipayGphone/.AlipayLogin t42}")
        }
        val rawBytes = rawDump.toByteArray(Charsets.UTF_8)
        assertTrue("Fixture must exceed 512 KiB (actual=${rawBytes.size})", rawBytes.size > 512 * 1024)

        val drained = ShizukuShellUserService.drainStreamBounded(
            stream = ByteArrayInputStream(rawBytes),
            maxBytes = ShizukuShellUserService.MAX_STREAM_BYTES,
            lineFilter = ShizukuDisplayInspector::isActivityDumpRelevantLine,
        )
        assertFalse("Filtered >512 KiB dump should not truncate", drained.truncated)
        assertTrue("Filtered output must remain compact (<4096 bytes, actual=${drained.bytes.size})", drained.bytes.size < 4096)

        val parsedExec = stubBinderManager().parseExecJson(ShizukuShellUserService.encodeExecResult(0, drained))
        assertEquals(
            listOf("com.eg.android.AlipayGphone" to "com.eg.android.AlipayGphone/com.eg.android.AlipayGphone.AlipayLogin"),
            ShizukuDisplayInspector.parseVisibleComponentsForDisplay(parsedExec.stdout, 0),
        )
        assertEquals(
            listOf("com.example.reader" to "com.example.reader/com.example.reader.ReaderActivity"),
            ShizukuDisplayInspector.parseVisibleComponentsForDisplay(parsedExec.stdout, 2),
        )
    }

    @Test
    fun emptyVirtualDisplay_failsClosedWithVirtualDisplayUnverifiedSurfaceDespiteTrailingGlobalTopResumed() = runTest {
        val rawDump = """
            ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)
            Display #0 (activities from top to bottom):
              ResumedActivity: ActivityRecord{d0 u0 com.taobao.taobao/.TBMainActivity t10}
            Display #2 (activities from top to bottom):
              (no activities)
            Resumed activities in task display areas (from top to bottom):
              ResumedActivity: ActivityRecord{g1 u0 com.taobao.taobao/.TBMainActivity t10}
            topResumedActivity=ActivityRecord{g1 u0 com.taobao.taobao/.TBMainActivity t10}
            mFocusedApp=ActivityRecord{g1 u0 com.taobao.taobao/.TBMainActivity t10}
        """.trimIndent()
        val parsedExec = filterThroughStream(rawDump)

        val query = ShizukuDisplayInspector.inspectExecResultForDisplay(parsedExec, 2)
        assertFalse("Empty VirtualDisplay must not be verified by trailing global topResumedActivity", query.verified)
        assertEquals("no_visible_components", query.unverifiedReason)
        assertTrue(query.components.isEmpty())

        val controller = armedController()
        val executor = ShizukuStepExecutor(
            context = null,
            backend = fakeBackend(
                controller = controller,
                activeDisplay = { 2 },
                onExec = { parsedExec },
            ),
            controller = controller,
            settleDelayMs = 0L,
        )
        val vdObs = executor.observeScreen(displayMode = ShizukuStepExecutor.MODE_VIRTUAL_DISPLAY)
        assertEquals(false, vdObs["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("CASHIER_HARD_FENCE_BLOCKED", vdObs["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("VIRTUAL_DISPLAY_UNVERIFIED_SURFACE", vdObs["reasonCode"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, vdObs["requiresMainScreenHandoff"]?.jsonPrimitive?.booleanOrNull)
    }

    @Test
    fun cashierHardFence_isolatesVirtualDisplayFromDisplay0TrailingGlobalFinancialActivity() = runTest {
        val rawDump = """
            ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)
            Display #0 (activities from top to bottom):
              ResumedActivity: ActivityRecord{d0 u0 com.eg.android.AlipayGphone/.AlipayLogin t42}
            Display #2 (activities from top to bottom):
              ResumedActivity: ActivityRecord{d2 u0 com.example.reader/.ReaderActivity t88}
              KeyguardController:
                mKeyguardShowing=false
            topResumedActivity=ActivityRecord{g1 u0 com.eg.android.AlipayGphone/.AlipayLogin t42}
            mFocusedApp=ActivityRecord{g2 u0 com.tencent.mm/.plugin.wallet_index.ui.WalletBrandUI t43}
        """.trimIndent()
        val parsedExec = filterThroughStream(rawDump)

        val controller = armedController()
        val executor = ShizukuStepExecutor(
            context = null,
            backend = fakeBackend(
                controller = controller,
                activeDisplay = { 2 },
                onExec = { parsedExec },
            ),
            controller = controller,
            settleDelayMs = 0L,
        )

        // Safe app on VirtualDisplay #2 must NOT be blocked or overwritten by Display #0's financial app.
        val vdObs = executor.observeScreen(displayMode = ShizukuStepExecutor.MODE_VIRTUAL_DISPLAY)
        assertEquals(true, vdObs["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("OK", vdObs["code"]?.jsonPrimitive?.contentOrNull)
        val vdScreen = vdObs["screen"]?.jsonObject
        assertEquals("com.example.reader", vdScreen?.get("packageName")?.jsonPrimitive?.contentOrNull)
        assertEquals("com.example.reader/com.example.reader.ReaderActivity", vdScreen?.get("activity")?.jsonPrimitive?.contentOrNull)

        // Main Display #0 remains hard-blocked by CashierHardFence.
        val mainObs = executor.observeScreen(displayMode = ShizukuStepExecutor.MODE_MAIN_SCREEN)
        assertEquals(false, mainObs["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("CASHIER_HARD_FENCE_BLOCKED", mainObs["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("FINANCIAL_PACKAGE_BLOCKED", mainObs["reasonCode"]?.jsonPrimitive?.contentOrNull)
    }
}
