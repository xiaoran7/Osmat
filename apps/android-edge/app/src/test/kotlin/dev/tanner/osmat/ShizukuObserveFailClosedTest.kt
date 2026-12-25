package dev.tanner.osmat

import dev.tanner.osmat.privilege.ShizukuBinderManager
import dev.tanner.osmat.privilege.ShizukuController
import dev.tanner.osmat.privilege.ShizukuStepExecutor
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/**
 * JVM unit tests verifying fail-closed Display 0 observation when `uiautomator dump` fails.
 *
 * Author: Tanner
 */
class ShizukuObserveFailClosedTest {

    private fun generateArmedController(): ShizukuController {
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

    private fun fakeBackend(
        controller: ShizukuController,
        xmlProvider: () -> ShizukuBinderManager.ShizukuXmlDumpResult,
        screenshotProvider: (Int) -> ByteArray = { byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0x01, 0x02, 0x03) },
        launchComponent: Pair<String, String> = "com.taobao.taobao" to "com.taobao.taobao/.TBMainActivity",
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
            virtualDisplayId = null,
            lastError = null,
        )

        override suspend fun dumpUiXml(displayId: Int) = xmlProvider()
        override suspend fun captureScreenshotBytes(displayId: Int) = screenshotProvider(displayId)
        override suspend fun exec(argv: List<String>, timeoutMs: Long, idempotent: Boolean) = onExec(argv)
        override suspend fun setClipboardText(text: String) = true
        override fun resolveLaunchComponent(query: String) = launchComponent
        override fun displaySize(displayId: Int) = 1080 to 2400
    }

    private val taobaoDumpsys = """
        Display #0 (type BUILT_IN):
          topResumedActivity=ActivityRecord{11a u0 com.taobao.taobao/.TBMainActivity t10}
    """.trimIndent()

    private val taobaoXml =
        """<hierarchy><node text="搜索" class="android.widget.Button" package="com.taobao.taobao" clickable="true" enabled="true" bounds="[100,200][300,280]" /></hierarchy>"""

    @Test
    fun observeScreen_display0DumpFailureFailsClosedSkipsScreenshotAndPreservesLastSha256() = runTest {
        val controller = generateArmedController()
        var dumpResult = ShizukuBinderManager.ShizukuXmlDumpResult(error = "UI_DUMP_TIMEOUT")
        var screenshotCalls = 0
        val fakeJpeg = "fake-jpeg-bytes-display0-screenshot".encodeToByteArray()

        val backend = fakeBackend(
            controller = controller,
            xmlProvider = { dumpResult },
            screenshotProvider = {
                screenshotCalls += 1
                fakeJpeg
            },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") ShizukuBinderManager.ShizukuExecResult(0, stdout = taobaoDumpsys)
                else ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        // 1. Direct Display 0 UI dump failure fails closed with zero screenshot capture calls.
        val failRes = executor.observeScreen(includeScreenshot = true, displayMode = ShizukuStepExecutor.MODE_MAIN_SCREEN)
        assertEquals(false, failRes["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("UNVERIFIED_MAIN_DISPLAY_SURFACE", failRes["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, failRes["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, failRes["armed"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("com.taobao.taobao", failRes["activePackage"]?.jsonPrimitive?.contentOrNull)
        assertTrue(failRes["detail"]?.jsonPrimitive?.contentOrNull.orEmpty().contains("ui_dump_error:UI_DUMP_TIMEOUT"))
        assertNull(failRes["screenshotBase64"])
        assertNull(failRes["screenshotSha256"])
        assertNull(failRes["screen"])
        assertEquals(0, screenshotCalls)

        // 2. Verified Display 0 control case succeeds and records lastScreenshotSha256.
        dumpResult = ShizukuBinderManager.ShizukuXmlDumpResult(xml = taobaoXml)
        val okRes = executor.observeScreen(includeScreenshot = true, displayMode = ShizukuStepExecutor.MODE_MAIN_SCREEN)
        assertEquals(true, okRes["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("OK", okRes["code"]?.jsonPrimitive?.contentOrNull)
        assertNotNull(okRes["screenshotBase64"]?.jsonPrimitive?.contentOrNull)
        assertEquals(false, okRes["screenshotUnchanged"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(1, screenshotCalls)

        // 3. Subsequent Display 0 dump failure skips screenshot capture and leaves lastScreenshotSha256 intact.
        dumpResult = ShizukuBinderManager.ShizukuXmlDumpResult(error = "UI_DUMP_TIMEOUT")
        val failAfterOk = executor.observeScreen(includeScreenshot = true, displayMode = ShizukuStepExecutor.MODE_MAIN_SCREEN)
        assertEquals(false, failAfterOk["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("UNVERIFIED_MAIN_DISPLAY_SURFACE", failAfterOk["code"]?.jsonPrimitive?.contentOrNull)
        assertNull(failAfterOk["screenshotBase64"])
        assertEquals(1, screenshotCalls)

        // 4. Next verified observation with identical bytes deduplicates against the preserved hash.
        dumpResult = ShizukuBinderManager.ShizukuXmlDumpResult(xml = taobaoXml)
        val dedupRes = executor.observeScreen(includeScreenshot = true, displayMode = ShizukuStepExecutor.MODE_MAIN_SCREEN)
        assertEquals(true, dedupRes["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, dedupRes["screenshotUnchanged"]?.jsonPrimitive?.booleanOrNull)
        assertNull(dedupRes["screenshotBase64"])
        assertEquals(2, screenshotCalls)
    }

    @Test
    fun observeScreen_display0DumpFailureClearsCachedScreenBeforeTapById() = runTest {
        val controller = generateArmedController()
        var dumpResult = ShizukuBinderManager.ShizukuXmlDumpResult(xml = taobaoXml)
        val inputCalls = ArrayList<List<String>>()

        val backend = fakeBackend(
            controller = controller,
            xmlProvider = { dumpResult },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") ShizukuBinderManager.ShizukuExecResult(0, stdout = taobaoDumpsys)
                else {
                    inputCalls.add(argv)
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        // Populate cachedScreen with a verified observation containing element #1.
        val initial = executor.observeScreen(includeScreenshot = false, displayMode = ShizukuStepExecutor.MODE_MAIN_SCREEN)
        assertEquals(true, initial["ok"]?.jsonPrimitive?.booleanOrNull)

        // Dump failure must clear cachedScreen.
        dumpResult = ShizukuBinderManager.ShizukuXmlDumpResult(error = "UI_DUMP_TIMEOUT")
        val failed = executor.observeScreen(includeScreenshot = true, displayMode = ShizukuStepExecutor.MODE_MAIN_SCREEN)
        assertEquals("UNVERIFIED_MAIN_DISPLAY_SURFACE", failed["code"]?.jsonPrimitive?.contentOrNull)

        // Even when live dump recovers, tap #1 must fail with STALE_ELEMENT because cachedScreen was cleared.
        dumpResult = ShizukuBinderManager.ShizukuXmlDumpResult(xml = taobaoXml)
        val tapRes = executor.executeActions(listOf("tap #1"))
        assertEquals(false, tapRes["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("STALE_ELEMENT", tapRes["code"]?.jsonPrimitive?.contentOrNull)
        assertTrue("No input command may execute after cachedScreen is cleared", inputCalls.isEmpty())
    }

    @Test
    fun launchApp_display0PostLaunchDumpFailureFailsClosedWithoutScreenshot() = runTest {
        val controller = generateArmedController()
        var screenshotCalls = 0

        val backend = fakeBackend(
            controller = controller,
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(error = "UI_DUMP_TIMEOUT") },
            screenshotProvider = {
                screenshotCalls += 1
                byteArrayOf(1, 2, 3, 4)
            },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") ShizukuBinderManager.ShizukuExecResult(0, stdout = taobaoDumpsys)
                else ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        val res = executor.launchApp(
            packageName = "com.taobao.taobao",
            displayMode = ShizukuStepExecutor.MODE_MAIN_SCREEN,
            includeScreenshot = true,
        )
        assertEquals(false, res["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("UNVERIFIED_MAIN_DISPLAY_SURFACE", res["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, res["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, res["armed"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("com.taobao.taobao", res["activePackage"]?.jsonPrimitive?.contentOrNull)
        assertNull(res["screenshotBase64"])
        assertEquals(0, screenshotCalls)
    }

    @Test
    fun executeActions_postBatchDisplay0DumpFailurePreservesStepsAndSkipsScreenshot() = runTest {
        val controller = generateArmedController()
        var screenshotCalls = 0
        val xmlQueue = ArrayDeque(
            listOf(
                ShizukuBinderManager.ShizukuXmlDumpResult(xml = taobaoXml),
                ShizukuBinderManager.ShizukuXmlDumpResult(error = "UI_DUMP_TIMEOUT"),
            ),
        )

        val backend = fakeBackend(
            controller = controller,
            xmlProvider = { xmlQueue.removeFirstOrNull() ?: ShizukuBinderManager.ShizukuXmlDumpResult(error = "UI_DUMP_TIMEOUT") },
            screenshotProvider = {
                screenshotCalls += 1
                byteArrayOf(9, 8, 7, 6)
            },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") ShizukuBinderManager.ShizukuExecResult(0, stdout = taobaoDumpsys)
                else ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        val res = executor.executeActions(actions = listOf("tap 200 240"), includeScreenshot = true)
        assertEquals(false, res["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("UNVERIFIED_MAIN_DISPLAY_SURFACE", res["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, res["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, res["armed"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("com.taobao.taobao", res["activePackage"]?.jsonPrimitive?.contentOrNull)
        assertNull(res["screenshotBase64"])
        assertEquals(0, screenshotCalls)

        val steps = res["steps"]?.jsonArray
        assertNotNull(steps)
        assertEquals(1, steps!!.size)
        val step0 = steps[0].jsonObject
        assertEquals(1, step0["n"]?.jsonPrimitive?.intOrNull)
        assertEquals("tap 200 240", step0["action"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, step0["ok"]?.jsonPrimitive?.booleanOrNull)
    }

    @Test
    fun observeScreen_cashierHardFenceTakesPrecedenceOverDisplay0DumpFailure() = runTest {
        val controller = generateArmedController()
        var screenshotCalls = 0
        var dumpsysTop = """
            Display #0 (type BUILT_IN):
              topResumedActivity=ActivityRecord{22b u0 com.eg.android.AlipayGphone/.AlipayLogin t10}
        """.trimIndent()

        val backend = fakeBackend(
            controller = controller,
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(error = "UI_DUMP_TIMEOUT") },
            screenshotProvider = {
                screenshotCalls += 1
                byteArrayOf(5, 4, 3, 2)
            },
            onExec = { ShizukuBinderManager.ShizukuExecResult(0, stdout = dumpsysTop) },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        // 1. Financial package blocked by CashierHardFence even when UI dump fails.
        val alipayRes = executor.observeScreen(includeScreenshot = true, displayMode = ShizukuStepExecutor.MODE_MAIN_SCREEN)
        assertEquals(false, alipayRes["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("CASHIER_HARD_FENCE_BLOCKED", alipayRes["code"]?.jsonPrimitive?.contentOrNull)
        assertFalse(alipayRes["recoverable"]?.jsonPrimitive?.booleanOrNull ?: true)
        assertEquals("FINANCIAL_PACKAGE_BLOCKED", alipayRes["reasonCode"]?.jsonPrimitive?.contentOrNull)
        assertNull(alipayRes["screenshotBase64"])
        assertEquals(0, screenshotCalls)

        // 2. Blocked WeChat remittance activity still returns CASHIER_HARD_FENCE_BLOCKED when UI dump fails.
        dumpsysTop = """
            Display #0 (type BUILT_IN):
              topResumedActivity=ActivityRecord{22c u0 com.tencent.mm/.plugin.remittance.ui.RemittanceUI t11}
        """.trimIndent()
        val remitRes = executor.observeScreen(includeScreenshot = true, displayMode = ShizukuStepExecutor.MODE_MAIN_SCREEN)
        assertEquals(false, remitRes["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("CASHIER_HARD_FENCE_BLOCKED", remitRes["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("WECHAT_PAY_ACTIVITY_BLOCKED", remitRes["reasonCode"]?.jsonPrimitive?.contentOrNull)
        assertNull(remitRes["screenshotBase64"])
        assertEquals(0, screenshotCalls)
    }
}
