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
        displaySizeProvider: () -> Pair<Int, Int> = { 1080 to 2400 },
        activeDisplayId: Int? = null,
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
            virtualDisplayId = activeDisplayId,
            lastError = null,
        )

        override suspend fun dumpUiXml(displayId: Int) = xmlProvider()
        override suspend fun captureScreenshotBytes(displayId: Int) = ByteArray(0)
        override suspend fun exec(argv: List<String>, timeoutMs: Long, idempotent: Boolean) = onExec(argv)
        override suspend fun setClipboardText(text: String) = true
        override fun resolveLaunchComponent(query: String) = "com.taobao.taobao" to "com.taobao.taobao/.TBMainActivity"
        override fun displaySize(displayId: Int) = displaySizeProvider()
        override fun activeDisplayId() = activeDisplayId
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

    @Test
    fun executeActions_clampsSwipeCoordinatesAndDurationToDisplayBounds() = runTest {
        val controller = generateArmedController()
        val inputCalls = ArrayList<List<String>>()
        val backend = fakeBackend(
            controller = controller,
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = taobaoXml) },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") {
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = taobaoDumpsys)
                } else {
                    inputCalls.add(argv)
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        for (invalid in listOf("swipe 10 20 30", "swipe 10 abc 30 40")) {
            val err = executor.executeActions(listOf(invalid))
            assertEquals(false, err["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("INVALID_ACTION", err["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals(true, err["recoverable"]?.jsonPrimitive?.booleanOrNull)
        }
        assertTrue(inputCalls.isEmpty())

        // Unobserved swipe (cachedScreen == null) succeeds and clamps coordinates to 0..1079 x 0..2399
        val res = executor.executeActions(
            listOf(
                "swipe -50 -20 2000 3000 400",
                "swipe 1080 2400 0 0 10",
                "swipe 100 200 300 400 99999",
                "swipe 100 200 300 400",
            ),
        )
        assertEquals(true, res["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(
            listOf(
                listOf("input", "swipe", "0", "0", "1079", "2399", "400"),
                listOf("input", "swipe", "1079", "2399", "0", "0", "50"),
                listOf("input", "swipe", "100", "200", "300", "400", "5000"),
                listOf("input", "swipe", "100", "200", "300", "400", "320"),
            ),
            inputCalls,
        )
        assertEquals(4, res["steps"]?.jsonArray?.size)
    }

    @Test
    fun executeActions_allowsPostMutationCoordinateSwipeInSameBatchAfterCachedScreenCleared() = runTest {
        val controller = generateArmedController()
        val inputCalls = ArrayList<List<String>>()
        val backend = fakeBackend(
            controller = controller,
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = taobaoXml) },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") {
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = taobaoDumpsys)
                } else {
                    inputCalls.add(argv)
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        // Step 1 clears cachedScreen via onMutated; step 2 still succeeds on the same Activity and display bounds.
        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)
        val res = executor.executeActions(listOf("tap 200 240", "swipe 100 500 900 500 300"))
        assertEquals(true, res["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(
            listOf(
                listOf("input", "tap", "200", "240"),
                listOf("input", "swipe", "100", "500", "900", "500", "300"),
            ),
            inputCalls,
        )
        assertEquals(2, res["steps"]?.jsonArray?.size)
    }

    @Test
    fun executeActions_returnsStaleElementWhenDisplayDimensionsChangeBeforeTapCoordinatesOrSwipe() = runTest {
        val controller = generateArmedController()
        var currentSize = 1080 to 2400
        val sameNodeXml = """
            <hierarchy>
              <node text="确认" class="android.widget.Button" package="com.example.reader" clickable="true" enabled="true" bounds="[100,200][300,280]" />
            </hierarchy>
        """.trimIndent()
        val inputCalls = ArrayList<List<String>>()
        val backend = fakeBackend(
            controller = controller,
            displaySizeProvider = { currentSize },
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = sameNodeXml) },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") {
                    ShizukuBinderManager.ShizukuExecResult(
                        0,
                        stdout = "Display #0 (type BUILT_IN):\n  topResumedActivity=ActivityRecord{11a u0 com.example.reader/.ReaderActivity t10}",
                    )
                } else {
                    inputCalls.add(argv)
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        // 1. Portrait -> Landscape rotation invalidates normalized tap x y
        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)
        currentSize = 2400 to 1080
        val rotatedTap = executor.executeActions(listOf("tap 0.5 0.5"))
        assertEquals(false, rotatedTap["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, rotatedTap["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("STALE_ELEMENT", rotatedTap["code"]?.jsonPrimitive?.contentOrNull)
        assertTrue(inputCalls.isEmpty())

        // 2. Height-only resize invalidates pixel tap x y
        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)
        currentSize = 2400 to 900
        val resizedTap = executor.executeActions(listOf("tap 500 400"))
        assertEquals(false, resizedTap["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, resizedTap["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("STALE_ELEMENT", resizedTap["code"]?.jsonPrimitive?.contentOrNull)
        assertTrue(inputCalls.isEmpty())

        // 3. Rotation invalidates swipe
        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)
        currentSize = 1080 to 2400
        val rotatedSwipe = executor.executeActions(listOf("swipe 200 400 800 400 300"))
        assertEquals(false, rotatedSwipe["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, rotatedSwipe["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("STALE_ELEMENT", rotatedSwipe["code"]?.jsonPrimitive?.contentOrNull)
        assertTrue(inputCalls.isEmpty())

        // 4. Height-only resize invalidates swipe, then re-observing lets tap succeed
        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)
        currentSize = 1080 to 1800
        val resizedSwipe = executor.executeActions(listOf("swipe 200 400 800 400"))
        assertEquals(false, resizedSwipe["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("STALE_ELEMENT", resizedSwipe["code"]?.jsonPrimitive?.contentOrNull)
        assertTrue(inputCalls.isEmpty())

        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)
        val okAfterReobserve = executor.executeActions(listOf("tap 0.5 0.5"))
        assertEquals(true, okAfterReobserve["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(listOf(listOf("input", "tap", "540", "900")), inputCalls)
    }

    @Test
    fun executeActions_returnsStaleElementWhenForegroundActivityChangesBeforeTapCoordinatesOrSwipe() = runTest {
        val controller = generateArmedController()
        var topComponent = "com.example.reader/.ReaderActivity"
        var currentPkg = "com.example.reader"
        val inputCalls = ArrayList<List<String>>()
        val backend = fakeBackend(
            controller = controller,
            xmlProvider = {
                ShizukuBinderManager.ShizukuXmlDumpResult(
                    xml = """<hierarchy><node text="确认" class="android.widget.Button" package="$currentPkg" clickable="true" enabled="true" bounds="[100,200][300,280]" /></hierarchy>""",
                )
            },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") {
                    ShizukuBinderManager.ShizukuExecResult(
                        0,
                        stdout = "Display #0 (type BUILT_IN):\n  topResumedActivity=ActivityRecord{11a u0 $topComponent t10}",
                    )
                } else {
                    inputCalls.add(argv)
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        // Activity changes after observeScreen(): malformed syntax still returns INVALID_ACTION first
        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)
        topComponent = "com.example.reader/.DetailActivity"
        val invalidTap = executor.executeActions(listOf("tap onlyOneArg"))
        assertEquals("INVALID_ACTION", invalidTap["code"]?.jsonPrimitive?.contentOrNull)
        val invalidSwipe = executor.executeActions(listOf("swipe 100 200"))
        assertEquals("INVALID_ACTION", invalidSwipe["code"]?.jsonPrimitive?.contentOrNull)

        // Valid tap x y fails closed with recoverable STALE_ELEMENT
        val staleTap = executor.executeActions(listOf("tap 200 240"))
        assertEquals(false, staleTap["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, staleTap["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("STALE_ELEMENT", staleTap["code"]?.jsonPrimitive?.contentOrNull)
        assertTrue(inputCalls.isEmpty())

        // Foreground package + activity change fails closed for swipe
        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)
        currentPkg = "com.example.other"
        topComponent = "com.example.other/.OtherActivity"
        val staleSwipe = executor.executeActions(listOf("swipe 100 200 500 600 250"))
        assertEquals(false, staleSwipe["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, staleSwipe["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("STALE_ELEMENT", staleSwipe["code"]?.jsonPrimitive?.contentOrNull)
        assertTrue(inputCalls.isEmpty())
    }

    @Test
    fun executeActions_returnsStaleElementOnMidBatchActivityNavigationBeforeCoordinateTapAndSwipe() = runTest {
        val controller = generateArmedController()
        var topComponent = "com.taobao.taobao/.TBMainActivity"
        val inputCalls = ArrayList<List<String>>()
        val backend = fakeBackend(
            controller = controller,
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = taobaoXml) },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") {
                    ShizukuBinderManager.ShizukuExecResult(
                        0,
                        stdout = "Display #0 (type BUILT_IN):\n  topResumedActivity=ActivityRecord{11a u0 $topComponent t10}",
                    )
                } else {
                    inputCalls.add(argv)
                    topComponent = "com.taobao.taobao/.DetailActivity"
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        // 1. Observed batch: step 1 mutates and navigates to DetailActivity; step 2 tap x y fails closed.
        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)
        val staleTap = executor.executeActions(listOf("tap 200 240", "tap 300 400"))
        assertEquals(false, staleTap["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("STALE_ELEMENT", staleTap["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, staleTap["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(listOf(listOf("input", "tap", "200", "240")), inputCalls)
        assertRecordedStep1Tap(staleTap["steps"]?.jsonArray)

        // 2. Observed batch: step 1 mutates and navigates to DetailActivity; step 2 swipe fails closed.
        topComponent = "com.taobao.taobao/.TBMainActivity"
        inputCalls.clear()
        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)
        val staleSwipe = executor.executeActions(listOf("tap 200 240", "swipe 100 500 900 500 300"))
        assertEquals(false, staleSwipe["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("STALE_ELEMENT", staleSwipe["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, staleSwipe["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(listOf(listOf("input", "tap", "200", "240")), inputCalls)
        assertRecordedStep1Tap(staleSwipe["steps"]?.jsonArray)

        // 3. Unobserved batch (cachedScreen == null): batchBaselineScreen falls back to initial live screen.
        topComponent = "com.taobao.taobao/.TBMainActivity"
        inputCalls.clear()
        executor.resetCachedState()
        val unobservedDrift = executor.executeActions(listOf("tap 200 240", "swipe 100 500 900 500 300"))
        assertEquals(false, unobservedDrift["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("STALE_ELEMENT", unobservedDrift["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, unobservedDrift["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(listOf(listOf("input", "tap", "200", "240")), inputCalls)
        assertRecordedStep1Tap(unobservedDrift["steps"]?.jsonArray)
    }

    @Test
    fun executeActions_returnsStaleElementOnMidBatchDisplayRotationBeforeCoordinateTapAndSwipe() = runTest {
        val controller = generateArmedController()
        var currentSize = 1080 to 2400
        val inputCalls = ArrayList<List<String>>()
        val backend = fakeBackend(
            controller = controller,
            displaySizeProvider = { currentSize },
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = taobaoXml) },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") {
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = taobaoDumpsys)
                } else {
                    inputCalls.add(argv)
                    currentSize = 2400 to 1080
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        // 1. Mid-batch rotation invalidates step 2 tap x y
        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)
        val rotatedTap = executor.executeActions(listOf("tap 200 240", "tap 0.5 0.5"))
        assertEquals(false, rotatedTap["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("STALE_ELEMENT", rotatedTap["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, rotatedTap["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(listOf(listOf("input", "tap", "200", "240")), inputCalls)
        assertRecordedStep1Tap(rotatedTap["steps"]?.jsonArray)

        // 2. Mid-batch rotation invalidates step 2 swipe
        currentSize = 1080 to 2400
        inputCalls.clear()
        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)
        val rotatedSwipe = executor.executeActions(listOf("tap 200 240", "swipe 100 500 900 500 300"))
        assertEquals(false, rotatedSwipe["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("STALE_ELEMENT", rotatedSwipe["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, rotatedSwipe["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(listOf(listOf("input", "tap", "200", "240")), inputCalls)
        assertRecordedStep1Tap(rotatedSwipe["steps"]?.jsonArray)

        // 3. Malformed syntax in step 2 still fails with INVALID_ACTION before drift check
        currentSize = 1080 to 2400
        inputCalls.clear()
        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)
        val invalidAfterRotate = executor.executeActions(listOf("tap 200 240", "tap onlyOneArg"))
        assertEquals(false, invalidAfterRotate["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("INVALID_ACTION", invalidAfterRotate["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, invalidAfterRotate["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(listOf(listOf("input", "tap", "200", "240")), inputCalls)
        assertRecordedStep1Tap(invalidAfterRotate["steps"]?.jsonArray)
    }

    @Test
    fun executeActions_scalesNormalizedSwipeCoordinatesAndPreservesIntegerPixels() = runTest {
        val controller = generateArmedController()
        val inputCalls = ArrayList<List<String>>()
        val backend = fakeBackend(
            controller = controller,
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = taobaoXml) },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") {
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = taobaoDumpsys)
                } else {
                    inputCalls.add(argv)
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        val res = executor.executeActions(
            listOf(
                "swipe 0.5 0.8 0.5 0.2",
                "swipe 0.0 1.0 1.0 0.0 450",
                "swipe 0 1 1 0 200",
                "swipe 120 800 960 800 280",
            ),
        )
        assertEquals(true, res["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(
            listOf(
                listOf("input", "swipe", "540", "1920", "540", "480", "320"),
                listOf("input", "swipe", "0", "2399", "1079", "0", "450"),
                listOf("input", "swipe", "0", "1", "1", "0", "200"),
                listOf("input", "swipe", "120", "800", "960", "800", "280"),
            ),
            inputCalls,
        )
        assertEquals(4, res["steps"]?.jsonArray?.size)
    }

    @Test
    fun executeActions_scalesNormalizedSwipeOnVirtualDisplayWithDisplayFlag() = runTest {
        val controller = generateArmedController()
        val inputCalls = ArrayList<List<String>>()
        val vdDumpsys = """
            Display #7 (type VIRTUAL):
              topResumedActivity=ActivityRecord{77b u0 com.taobao.taobao/.TBMainActivity t21}
        """.trimIndent()
        val backend = fakeBackend(
            controller = controller,
            displaySizeProvider = { 720 to 1280 },
            activeDisplayId = 7,
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = "") },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") {
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = vdDumpsys)
                } else {
                    inputCalls.add(argv)
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        val res = executor.executeActions(listOf("swipe 0.5 0.8 0.5 0.2 350", "swipe 0.0 0.0 1.0 1.0"))
        assertEquals(true, res["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(
            listOf(
                listOf("input", "-d", "7", "swipe", "360", "1024", "360", "256", "350"),
                listOf("input", "-d", "7", "swipe", "0", "0", "719", "1279", "320"),
            ),
            inputCalls,
        )
        assertEquals(2, res["steps"]?.jsonArray?.size)
    }

    @Test
    fun executeActions_rejectsNonFiniteSwipeCoordinatesWithoutDispatchingInput() = runTest {
        val controller = generateArmedController()
        val inputCalls = ArrayList<List<String>>()
        val backend = fakeBackend(
            controller = controller,
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = taobaoXml) },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") {
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = taobaoDumpsys)
                } else {
                    inputCalls.add(argv)
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        val invalidActions = listOf(
            "swipe NaN 0.8 0.5 0.2",
            "swipe 0.5 Infinity 0.5 0.2",
            "swipe 0.5 0.8 -Infinity 0.2",
            "swipe 0.5 0.8 0.5 NaN",
        )
        for (action in invalidActions) {
            val res = executor.executeActions(listOf(action))
            assertEquals("Expected ok=false for '$action'", false, res["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("Expected INVALID_ACTION for '$action'", "INVALID_ACTION", res["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals("Expected recoverable=true for '$action'", true, res["recoverable"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("Expected empty steps for first-step failure '$action'", 0, res["steps"]?.jsonArray?.size)
        }
        assertTrue("No input command should be dispatched for non-finite swipe coordinates", inputCalls.isEmpty())
    }

    @Test
    fun executeActions_returnsStaleElementOnForegroundDriftDuringTapByLabel() = runTest {
        val controller = generateArmedController()
        var topComponent = "com.example.reader/.ReaderActivity"
        var currentXml = """<hierarchy><node text="确定" class="android.widget.Button" package="com.example.reader" clickable="true" enabled="true" bounds="[100,200][300,280]" /></hierarchy>"""
        val inputCalls = ArrayList<List<String>>()
        var fallbackSwitchArmed = false
        var dumpCount = 0
        val backend = fakeBackend(
            controller = controller,
            xmlProvider = {
                dumpCount++
                ShizukuBinderManager.ShizukuXmlDumpResult(xml = currentXml)
            },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") {
                    if (fallbackSwitchArmed && dumpCount >= 1) {
                        fallbackSwitchArmed = false
                        topComponent = "com.android.permissioncontroller/.GrantPermissionsActivity"
                        currentXml = """<hierarchy><node text="允许" class="android.widget.Button" package="com.android.permissioncontroller" clickable="true" enabled="true" bounds="[640,1700][940,1820]" /></hierarchy>"""
                    }
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "Display #0 (type BUILT_IN):\n  topResumedActivity=ActivityRecord{11a u0 $topComponent t10}")
                } else {
                    inputCalls.add(argv)
                    topComponent = "com.example.other/.ExternalConfirmActivity"
                    currentXml = """<hierarchy><node text="确定" class="android.widget.Button" package="com.example.other" clickable="true" enabled="true" bounds="[500,1500][800,1620]" /></hierarchy>"""
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        // 1. Pre-batch cross-app drift on tap "label": returns STALE_ELEMENT, clears cachedScreen, zero input tap.
        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)
        topComponent = "com.android.permissioncontroller/.GrantPermissionsActivity"
        currentXml = """<hierarchy><node text="确定" class="android.widget.Button" package="com.android.permissioncontroller" clickable="true" enabled="true" bounds="[600,1800][900,1920]" /></hierarchy>"""
        val preBatchDrift = executor.executeActions(listOf("""tap "确定""""))
        assertEquals(false, preBatchDrift["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("STALE_ELEMENT", preBatchDrift["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, preBatchDrift["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertTrue(inputCalls.isEmpty())
        // Verify cachedScreen was cleared: returning to original activity and tapping #1 without observeScreen still fails closed.
        topComponent = "com.example.reader/.ReaderActivity"
        currentXml = """<hierarchy><node text="确定" class="android.widget.Button" package="com.example.reader" clickable="true" enabled="true" bounds="[100,200][300,280]" /></hierarchy>"""
        val staleById = executor.executeActions(listOf("tap #1"))
        assertEquals("STALE_ELEMENT", staleById["code"]?.jsonPrimitive?.contentOrNull)
        assertTrue(inputCalls.isEmpty())

        // 2. Fallback-lookup cross-app drift during secondary live capture: returns STALE_ELEMENT, zero input tap.
        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)
        currentXml = """<hierarchy><node text="加载中" class="android.widget.TextView" package="com.example.reader" clickable="false" enabled="true" bounds="[100,200][300,280]" /></hierarchy>"""
        dumpCount = 0
        fallbackSwitchArmed = true
        val fallbackDrift = executor.executeActions(listOf("""tap "允许""""))
        assertEquals(false, fallbackDrift["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("STALE_ELEMENT", fallbackDrift["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, fallbackDrift["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertTrue(inputCalls.isEmpty())

        // 3. Mid-batch cross-app drift: step 1 succeeds and is preserved in steps, step 2 returns STALE_ELEMENT.
        topComponent = "com.example.reader/.ReaderActivity"
        currentXml = """<hierarchy><node text="继续" class="android.widget.Button" package="com.example.reader" clickable="true" enabled="true" bounds="[100,200][300,280]" /></hierarchy>"""
        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)
        val midBatchDrift = executor.executeActions(listOf("""tap "继续"""", """tap "确定""""))
        assertEquals(false, midBatchDrift["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("STALE_ELEMENT", midBatchDrift["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, midBatchDrift["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(listOf(listOf("input", "tap", "200", "240")), inputCalls)
        val steps = midBatchDrift["steps"]?.jsonArray
        assertEquals(1, steps?.size)
        assertEquals("""tap "继续"""", steps?.get(0)?.jsonObject?.get("action")?.jsonPrimitive?.contentOrNull)
    }

    @Test
    fun executeActions_rejectsForeignOverlayNodeAndAllowsSameActivityRotationForTapByLabel() = runTest {
        val controller = generateArmedController()
        var currentSize = 1080 to 2400
        var currentXml = """<hierarchy><node text="确定" class="android.widget.Button" package="com.example.reader" clickable="true" enabled="true" bounds="[100,200][300,280]" /></hierarchy>"""
        val inputCalls = ArrayList<List<String>>()
        val backend = fakeBackend(
            controller = controller,
            displaySizeProvider = { currentSize },
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = currentXml) },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") {
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "Display #0 (type BUILT_IN):\n  topResumedActivity=ActivityRecord{11a u0 com.example.reader/.ReaderActivity t10}")
                } else {
                    inputCalls.add(argv)
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        // 1. Foreign-package overlay node on same foreground activity is rejected with STALE_ELEMENT.
        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)
        currentXml = """<hierarchy><node text="确定" class="android.widget.Button" package="com.android.permissioncontroller" clickable="true" enabled="true" bounds="[600,1800][900,1920]" /></hierarchy>"""
        val overlayRes = executor.executeActions(listOf("""tap "确定""""))
        assertEquals(false, overlayRes["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("STALE_ELEMENT", overlayRes["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, overlayRes["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertTrue(inputCalls.isEmpty())

        // 2. Same-activity display rotation (1080x2400 -> 2400x1080) still succeeds for tap "label".
        currentXml = """<hierarchy><node text="确定" class="android.widget.Button" package="com.example.reader" clickable="true" enabled="true" bounds="[100,200][300,280]" /></hierarchy>"""
        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)
        currentSize = 2400 to 1080
        currentXml = """<hierarchy><node text="确定" class="android.widget.Button" package="com.example.reader" clickable="true" enabled="true" bounds="[1800,300][2200,420]" /></hierarchy>"""
        val rotatedRes = executor.executeActions(listOf("""tap "确定""""))
        assertEquals(true, rotatedRes["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(listOf(listOf("input", "tap", "2000", "360")), inputCalls)
    }
}
