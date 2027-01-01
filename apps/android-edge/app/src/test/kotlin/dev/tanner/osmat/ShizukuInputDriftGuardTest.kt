package dev.tanner.osmat

import dev.tanner.osmat.privilege.ShizukuBinderManager
import dev.tanner.osmat.privilege.ShizukuController
import dev.tanner.osmat.privilege.ShizukuStepExecutor
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/**
 * Behavioral regression tests for foreground drift enforcement on Shizuku `scroll`, `type`,
 * and `key` actions, including clipboard protection, same-activity rotation continuity,
 * and `CashierHardFence` precedence.
 *
 * Author: Tanner
 */
class ShizukuInputDriftGuardTest {

    private val chatXml = """
        <hierarchy>
          <node text="发送" class="android.widget.Button" package="com.example.chat" clickable="true" enabled="true" bounds="[100,200][300,280]" />
        </hierarchy>
    """.trimIndent()

    private val otherAppXml = """
        <hierarchy>
          <node text="其他应用" class="android.widget.TextView" package="com.example.notes" clickable="false" enabled="true" bounds="[100,200][500,280]" />
        </hierarchy>
    """.trimIndent()

    private val cashierXml = """
        <hierarchy>
          <node text="确认支付" class="android.widget.Button" package="com.eg.android.alipaygphone" clickable="true" enabled="true" bounds="[200,1600][880,1740]" />
        </hierarchy>
    """.trimIndent()

    private val passwordXml = """
        <hierarchy>
          <node text="" class="android.widget.EditText" package="com.example.notes" password="true" clickable="true" enabled="true" bounds="[120,600][960,720]" />
        </hierarchy>
    """.trimIndent()

    private fun armedController(): ShizukuController {
        val kp: KeyPair = KeyPairGenerator.getInstance("EC").apply {
            initialize(ECGenParameterSpec("secp256r1"))
        }.generateKeyPair()
        val controller = ShizukuController(hardwarePublicKeyProvider = { kp.public })
        val ch = controller.issueArmChallenge()
        val sig = Signature.getInstance("SHA256withECDSA").run {
            initSign(kp.private)
            update(ch.challengeBytes)
            sign()
        }.joinToString("") { "%02x".format(it) }
        assertTrue(controller.armWithSignature(sig))
        return controller
    }

    private fun dumpsysFor(component: String, displayId: Int = 0): String =
        "Display #$displayId (type BUILT_IN):\n  topResumedActivity=ActivityRecord{11a u0 $component t10}"

    private fun fakeBackend(
        controller: ShizukuController,
        displaySizeProvider: (Int) -> Pair<Int, Int> = { 1080 to 2400 },
        xmlProvider: (Int) -> ShizukuBinderManager.ShizukuXmlDumpResult,
        onClipboardWrite: (String) -> Boolean = { true },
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

        override suspend fun dumpUiXml(displayId: Int) = xmlProvider(displayId)
        override suspend fun captureScreenshotBytes(displayId: Int) = ByteArray(0)
        override suspend fun exec(argv: List<String>, timeoutMs: Long, idempotent: Boolean) = onExec(argv)
        override suspend fun setClipboardText(text: String) = onClipboardWrite(text)
        override fun resolveLaunchComponent(query: String) = "com.example.chat" to "com.example.chat/.ChatActivity"
        override fun displaySize(displayId: Int) = displaySizeProvider(displayId)
        override fun activeDisplayId(): Int? = null
    }

    @Test
    fun executeActions_preBatchDriftBlocksAsciiUnicodeKeyAndScrollWithoutInputOrClipboard() = runTest {
        val driftedActions = listOf(
            """type "hello world"""",
            """type "你好世界"""",
            "key enter",
            "scroll down",
        )

        for (action in driftedActions) {
            val controller = armedController()
            var topComponent = "com.example.chat/.ChatActivity"
            var currentXml = chatXml
            val inputCalls = ArrayList<List<String>>()
            val clipboardWrites = ArrayList<String>()

            val backend = fakeBackend(
                controller = controller,
                xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = currentXml) },
                onClipboardWrite = { text ->
                    clipboardWrites.add(text)
                    true
                },
                onExec = { argv ->
                    if (argv.firstOrNull() == "dumpsys") {
                        ShizukuBinderManager.ShizukuExecResult(0, stdout = dumpsysFor(topComponent))
                    } else {
                        inputCalls.add(argv)
                        ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                    }
                },
            )
            val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

            assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)

            // Foreground jumps to a different non-cashier app before the batch starts.
            topComponent = "com.example.notes/.NotesActivity"
            currentXml = otherAppXml

            val res = executor.executeActions(listOf(action))
            assertEquals("Expected ok=false for pre-batch drifted `$action`", false, res["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("Expected STALE_ELEMENT for pre-batch drifted `$action`", "STALE_ELEMENT", res["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals("Expected recoverable=true for pre-batch drifted `$action`", true, res["recoverable"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("Expected 0 steps for pre-batch drifted `$action`", 0, res["steps"]?.jsonArray?.size)
            assertTrue("No input command should be dispatched for `$action`", inputCalls.isEmpty())
            assertTrue("Clipboard must not be polluted for `$action`", clipboardWrites.isEmpty())

            // Returning to original activity without re-observing must still fail closed on #id because cachedScreen was cleared.
            topComponent = "com.example.chat/.ChatActivity"
            currentXml = chatXml
            val staleTap = executor.executeActions(listOf("tap #1"))
            assertEquals("STALE_ELEMENT", staleTap["code"]?.jsonPrimitive?.contentOrNull)
            assertTrue(inputCalls.isEmpty())
        }
    }

    @Test
    fun executeActions_midBatchStep2DriftPreservesStep1AndBlocksAsciiUnicodeKeyAndScroll() = runTest {
        val driftedStep2Actions = listOf(
            """type "hello world"""",
            """type "你好世界"""",
            "key enter",
            "scroll down",
        )

        for (step2Action in driftedStep2Actions) {
            val controller = armedController()
            var topComponent = "com.example.chat/.ChatActivity"
            var currentXml = chatXml
            val inputCalls = ArrayList<List<String>>()
            val clipboardWrites = ArrayList<String>()

            val backend = fakeBackend(
                controller = controller,
                xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = currentXml) },
                onClipboardWrite = { text ->
                    clipboardWrites.add(text)
                    true
                },
                onExec = { argv ->
                    if (argv.firstOrNull() == "dumpsys") {
                        ShizukuBinderManager.ShizukuExecResult(0, stdout = dumpsysFor(topComponent))
                    } else {
                        inputCalls.add(argv)
                        // Step 1 triggers a foreground jump to another app before step 2 executes.
                        if (inputCalls.size == 1) {
                            topComponent = "com.example.notes/.NotesActivity"
                            currentXml = otherAppXml
                        }
                        ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                    }
                },
            )
            val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

            assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)

            val res = executor.executeActions(listOf("""tap "发送"""", step2Action))
            assertEquals("Expected ok=false for mid-batch drifted `$step2Action`", false, res["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("Expected STALE_ELEMENT for mid-batch drifted `$step2Action`", "STALE_ELEMENT", res["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals("Expected recoverable=true for mid-batch drifted `$step2Action`", true, res["recoverable"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(
                "Only step 1 input should be dispatched before `$step2Action` is blocked",
                listOf(listOf("input", "tap", "200", "240")),
                inputCalls,
            )
            assertTrue("Clipboard must not be polluted for mid-batch drifted `$step2Action`", clipboardWrites.isEmpty())

            val steps = res["steps"]?.jsonArray
            assertEquals("Step 1 must be preserved in steps for `$step2Action`", 1, steps?.size)
            assertEquals("""tap "发送"""", steps?.get(0)?.jsonObject?.get("action")?.jsonPrimitive?.contentOrNull)
            assertEquals(true, steps?.get(0)?.jsonObject?.get("ok")?.jsonPrimitive?.booleanOrNull)
        }
    }

    @Test
    fun executeActions_allowsSameActivityRotationForScrollTypeAndKey() = runTest {
        val controller = armedController()
        var currentSize = 1080 to 2400
        val inputCalls = ArrayList<List<String>>()
        val clipboardWrites = ArrayList<String>()

        val backend = fakeBackend(
            controller = controller,
            displaySizeProvider = { currentSize },
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = chatXml) },
            onClipboardWrite = { text ->
                clipboardWrites.add(text)
                true
            },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") {
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = dumpsysFor("com.example.chat/.ChatActivity"))
                } else {
                    inputCalls.add(argv)
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)

        // Rotate display from 1080x2400 to 2400x1080 within the same activity and display.
        currentSize = 2400 to 1080
        val res = executor.executeActions(
            listOf(
                "scroll down",
                """type "hello world"""",
                """type "你好"""",
                "key enter",
            ),
        )
        assertEquals(true, res["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(listOf("你好"), clipboardWrites)
        assertEquals(
            listOf(
                listOf("input", "swipe", "1200", "810", "1200", "270", "340"),
                listOf("input", "text", "hello%sworld"),
                listOf("input", "keyevent", "279"),
                listOf("input", "keyevent", "66"),
            ),
            inputCalls,
        )
        assertEquals(4, res["steps"]?.jsonArray?.size)
    }

    @Test
    fun executeActions_cashierHardFenceTakesPrecedenceOverDriftGuardOnPaymentAndPasswordScreens() = runTest {
        val scenarios = listOf(
            Triple("com.eg.android.alipaygphone/.AlipayCashierActivity", cashierXml, """type "你好世界""""),
            Triple("com.example.notes/.VaultUnlockActivity", passwordXml, "key enter"),
        )

        for ((targetComponent, targetXml, action) in scenarios) {
            // 1. Pre-batch drift into cashier/password screen.
            run {
                val controller = armedController()
                var topComponent = "com.example.chat/.ChatActivity"
                var currentXml = chatXml
                val inputCalls = ArrayList<List<String>>()
                val clipboardWrites = ArrayList<String>()

                val backend = fakeBackend(
                    controller = controller,
                    xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = currentXml) },
                    onClipboardWrite = { text ->
                        clipboardWrites.add(text)
                        true
                    },
                    onExec = { argv ->
                        if (argv.firstOrNull() == "dumpsys") {
                            ShizukuBinderManager.ShizukuExecResult(0, stdout = dumpsysFor(topComponent))
                        } else {
                            inputCalls.add(argv)
                            ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                        }
                    },
                )
                val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

                assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)
                topComponent = targetComponent
                currentXml = targetXml

                val res = executor.executeActions(listOf(action))
                assertEquals(false, res["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("CASHIER_HARD_FENCE_BLOCKED", res["code"]?.jsonPrimitive?.contentOrNull)
                assertEquals(true, res["requiresMainScreenHandoff"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(false, res["recoverable"]?.jsonPrimitive?.booleanOrNull)
                assertTrue(inputCalls.isEmpty())
                assertTrue(clipboardWrites.isEmpty())
            }

            // 2. Mid-batch drift into cashier/password screen.
            run {
                val controller = armedController()
                var topComponent = "com.example.chat/.ChatActivity"
                var currentXml = chatXml
                val inputCalls = ArrayList<List<String>>()
                val clipboardWrites = ArrayList<String>()

                val backend = fakeBackend(
                    controller = controller,
                    xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = currentXml) },
                    onClipboardWrite = { text ->
                        clipboardWrites.add(text)
                        true
                    },
                    onExec = { argv ->
                        if (argv.firstOrNull() == "dumpsys") {
                            ShizukuBinderManager.ShizukuExecResult(0, stdout = dumpsysFor(topComponent))
                        } else {
                            inputCalls.add(argv)
                            if (inputCalls.size == 1) {
                                topComponent = targetComponent
                                currentXml = targetXml
                            }
                            ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                        }
                    },
                )
                val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

                assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)

                val res = executor.executeActions(listOf("""tap "发送"""", action))
                assertEquals(false, res["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("CASHIER_HARD_FENCE_BLOCKED", res["code"]?.jsonPrimitive?.contentOrNull)
                assertEquals(true, res["requiresMainScreenHandoff"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(false, res["recoverable"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(listOf(listOf("input", "tap", "200", "240")), inputCalls)
                assertTrue(clipboardWrites.isEmpty())
                assertEquals(1, res["steps"]?.jsonArray?.size)
            }
        }
    }
}
