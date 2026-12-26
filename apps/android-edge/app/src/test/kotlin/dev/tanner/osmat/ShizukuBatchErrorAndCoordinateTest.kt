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
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/**
 * JVM unit tests verifying that [ShizukuStepExecutor.executeActions] preserves executed `steps`
 * on every mid-batch error path and rejects non-finite `tap x y` coordinates cleanly.
 *
 * Author: Tanner
 */
class ShizukuBatchErrorAndCoordinateTest {

    private fun generateArmedController(
        isKeyguardLockedProvider: () -> Boolean = { false },
    ): ShizukuController {
        val kp: KeyPair = KeyPairGenerator.getInstance("EC").apply {
            initialize(ECGenParameterSpec("secp256r1"))
        }.generateKeyPair()
        val controller = ShizukuController(
            isKeyguardLockedProvider = isKeyguardLockedProvider,
            hardwarePublicKeyProvider = { kp.public },
        )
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
        keyguardLocked: () -> Boolean = { false },
        xmlProvider: () -> ShizukuBinderManager.ShizukuXmlDumpResult,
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
            keyguardLocked = keyguardLocked(),
            virtualDisplayId = null,
            lastError = null,
        )

        override suspend fun dumpUiXml(displayId: Int) = xmlProvider()
        override suspend fun captureScreenshotBytes(displayId: Int) = ByteArray(0)
        override suspend fun exec(argv: List<String>, timeoutMs: Long, idempotent: Boolean) = onExec(argv)
        override suspend fun setClipboardText(text: String) = true
        override fun resolveLaunchComponent(query: String) = "com.taobao.taobao" to "com.taobao.taobao/.TBMainActivity"
        override fun displaySize(displayId: Int) = 1080 to 2400
    }

    private val taobaoDumpsys = """
        Display #0 (type BUILT_IN):
          topResumedActivity=ActivityRecord{11a u0 com.taobao.taobao/.TBMainActivity t10}
    """.trimIndent()

    private val taobaoXml =
        """<hierarchy><node text="搜索" class="android.widget.Button" package="com.taobao.taobao" clickable="true" enabled="true" bounds="[100,200][300,280]" /></hierarchy>"""

    private val cashierXml =
        """<hierarchy><node text="立即支付" class="android.widget.Button" package="com.taobao.taobao" clickable="true" enabled="true" bounds="[100,200][300,280]" /></hierarchy>"""

    private fun assertRecordedStep1Tap(steps: kotlinx.serialization.json.JsonArray?) {
        assertNotNull("Expected steps array in error response", steps)
        assertEquals(1, steps!!.size)
        val step1 = steps[0].jsonObject
        assertEquals(1, step1["n"]?.jsonPrimitive?.intOrNull)
        assertEquals("tap 200 240", step1["action"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, step1["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(200, step1["x"]?.jsonPrimitive?.intOrNull)
        assertEquals(240, step1["y"]?.jsonPrimitive?.intOrNull)
    }

    @Test
    fun executeActions_attachesExecutedStepsWhenStep2FailsWithNotFound() = runTest {
        val controller = generateArmedController()
        val inputCalls = ArrayList<List<String>>()
        val backend = fakeBackend(
            controller = controller,
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = taobaoXml) },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") ShizukuBinderManager.ShizukuExecResult(0, stdout = taobaoDumpsys)
                else {
                    inputCalls.add(argv)
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        val res = executor.executeActions(listOf("tap 200 240", """tap "不存在按钮""""))
        assertEquals(false, res["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("NOT_FOUND", res["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, res["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(listOf(listOf("input", "tap", "200", "240")), inputCalls)
        assertRecordedStep1Tap(res["steps"]?.jsonArray)
    }

    @Test
    fun executeActions_attachesExecutedStepsWhenDisarmedMidBatch() = runTest {
        val controller = generateArmedController()
        val backend = fakeBackend(
            controller = controller,
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = taobaoXml) },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") {
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = taobaoDumpsys)
                } else {
                    controller.disarm()
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        val res = executor.executeActions(listOf("tap 200 240", "tap 300 400"))
        assertEquals(false, res["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("SHIZUKU_DISARMED", res["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, res["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertRecordedStep1Tap(res["steps"]?.jsonArray)
    }

    @Test
    fun executeActions_attachesExecutedStepsWhenKeyguardLocksMidBatch() = runTest {
        var keyguardLocked = false
        val controller = generateArmedController(isKeyguardLockedProvider = { keyguardLocked })
        val backend = fakeBackend(
            controller = controller,
            keyguardLocked = { keyguardLocked },
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = taobaoXml) },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") {
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = taobaoDumpsys)
                } else {
                    keyguardLocked = true
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        val res = executor.executeActions(listOf("tap 200 240", "tap 300 400"))
        assertEquals(false, res["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("USER_UNLOCK_REQUIRED", res["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, res["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertRecordedStep1Tap(res["steps"]?.jsonArray)
    }

    @Test
    fun executeActions_attachesExecutedStepsAndPreservesFenceFieldsOnMidBatchLiveScreenBlocked() = runTest {
        val controller = generateArmedController()
        val xmlQueue = ArrayDeque(
            listOf(
                ShizukuBinderManager.ShizukuXmlDumpResult(xml = taobaoXml),
                ShizukuBinderManager.ShizukuXmlDumpResult(xml = cashierXml),
            ),
        )
        val backend = fakeBackend(
            controller = controller,
            xmlProvider = { xmlQueue.removeFirstOrNull() ?: ShizukuBinderManager.ShizukuXmlDumpResult(xml = cashierXml) },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") ShizukuBinderManager.ShizukuExecResult(0, stdout = taobaoDumpsys)
                else ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        val res = executor.executeActions(listOf("tap 200 240", "tap 300 400"))
        assertEquals(false, res["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("CASHIER_HARD_FENCE_BLOCKED", res["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(false, res["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("PAYMENT_EXECUTION_TEXT_DETECTED", res["reasonCode"]?.jsonPrimitive?.contentOrNull)
        assertEquals("立即支付", res["matchedSignal"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, res["requiresMainScreenHandoff"]?.jsonPrimitive?.booleanOrNull)
        assertRecordedStep1Tap(res["steps"]?.jsonArray)
    }

    @Test
    fun executeActions_rejectsNonFiniteTapCoordinatesWithoutThrowingOrDispatchingInput() = runTest {
        val controller = generateArmedController()
        val inputCalls = ArrayList<List<String>>()
        val backend = fakeBackend(
            controller = controller,
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = taobaoXml) },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") ShizukuBinderManager.ShizukuExecResult(0, stdout = taobaoDumpsys)
                else {
                    inputCalls.add(argv)
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        for (action in listOf("tap NaN 100", "tap 100 NaN", "tap Infinity 100", "tap -Infinity 100")) {
            val res = executor.executeActions(listOf(action))
            assertEquals("Expected ok=false for '$action'", false, res["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("Expected INVALID_ACTION for '$action'", "INVALID_ACTION", res["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals("Expected recoverable=true for '$action'", true, res["recoverable"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("Expected empty steps for first-step failure '$action'", 0, res["steps"]?.jsonArray?.size)
        }
        assertTrue("No input command should be dispatched for non-finite coordinates", inputCalls.isEmpty())

        // Valid relative decimal and integer pixel coordinates continue to dispatch normally.
        val validRes = executor.executeActions(listOf("tap 0.5 0.25", "tap 200 240"))
        assertEquals(true, validRes["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(
            listOf(
                listOf("input", "tap", "540", "600"),
                listOf("input", "tap", "200", "240"),
            ),
            inputCalls,
        )
        assertEquals(2, validRes["steps"]?.jsonArray?.size)
    }
}
