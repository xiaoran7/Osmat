package dev.tanner.osmat

import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.os.Build
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.privilege.ShizukuBinderManager
import dev.tanner.osmat.privilege.ShizukuController
import dev.tanner.osmat.privilege.ShizukuDisplayInspector
import dev.tanner.osmat.privilege.ShizukuStepExecutor
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import sun.misc.Unsafe
import java.nio.file.Files
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Behavioral regression tests for live display bounds refresh across rotations/resizes
 * and unified `observeScreen` / `executeActions` display routing.
 *
 * Author: Tanner
 */
class ShizukuDisplayBoundsAndRoutingTest {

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

    private fun createFakeVirtualDisplaySession(displayId: Int): ShizukuController.VirtualDisplaySession {
        val unsafeField = Unsafe::class.java.getDeclaredField("theUnsafe").apply { isAccessible = true }
        val unsafe = unsafeField.get(null) as Unsafe
        val vd = unsafe.allocateInstance(VirtualDisplay::class.java) as VirtualDisplay
        val reader = unsafe.allocateInstance(ImageReader::class.java) as ImageReader
        return ShizukuController.VirtualDisplaySession(
            displayId = displayId,
            width = ShizukuController.DEFAULT_VD_WIDTH,
            height = ShizukuController.DEFAULT_VD_HEIGHT,
            densityDpi = ShizukuController.DEFAULT_VD_DPI,
            virtualDisplay = vd,
            imageReader = reader,
        )
    }

    private fun attachFakeVirtualDisplaySession(executor: ShizukuStepExecutor, displayId: Int) {
        val field = ShizukuStepExecutor::class.java.getDeclaredField("virtualDisplaySession").apply { isAccessible = true }
        field.set(executor, createFakeVirtualDisplaySession(displayId))
    }

    private fun getVirtualDisplaySession(executor: ShizukuStepExecutor): ShizukuController.VirtualDisplaySession? {
        val field = ShizukuStepExecutor::class.java.getDeclaredField("virtualDisplaySession").apply { isAccessible = true }
        return field.get(executor) as? ShizukuController.VirtualDisplaySession
    }

    private fun fakeBackend(
        controller: ShizukuController,
        displaySizeProvider: (Int) -> Pair<Int, Int> = { 1080 to 2400 },
        activeDisplay: () -> Int? = { null },
        xmlProvider: (Int) -> ShizukuBinderManager.ShizukuXmlDumpResult,
        screenshotBytes: ByteArray = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0x01, 0x02),
        onExec: (List<String>) -> ShizukuBinderManager.ShizukuExecResult = {
            ShizukuBinderManager.ShizukuExecResult(exitCode = 0, stdout = "ok")
        },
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

        override suspend fun dumpUiXml(displayId: Int) = xmlProvider(displayId)
        override suspend fun captureScreenshotBytes(displayId: Int) = screenshotBytes
        override suspend fun exec(argv: List<String>, timeoutMs: Long, idempotent: Boolean) = onExec(argv)
        override suspend fun setClipboardText(text: String) = true
        override fun resolveLaunchComponent(query: String) = "com.example.reader" to "com.example.reader/.ReaderActivity"
        override fun displaySize(displayId: Int) = displaySizeProvider(displayId)
        override fun activeDisplayId(): Int? = activeDisplay()
    }

    @Test
    fun executeActions_refreshesLiveBoundsAfterMidBatchRotationForRightHalfNodesNormalizedTapAndScroll() = runTest {
        val controller = armedController()
        var currentSize = 1080 to 2400
        var currentXml = """
            <hierarchy>
              <node text="横屏切换" class="android.widget.Button" package="com.example.reader" clickable="true" enabled="true" bounds="[100,200][300,280]" />
            </hierarchy>
        """.trimIndent()
        val landscapeXml = """
            <hierarchy>
              <node text="左侧目录" class="android.widget.Button" package="com.example.reader" clickable="true" enabled="true" bounds="[80,120][400,220]" />
              <node text="右侧确认" class="android.widget.Button" package="com.example.reader" clickable="true" enabled="true" bounds="[1600,200][2000,320]" />
            </hierarchy>
        """.trimIndent()
        val inputCalls = ArrayList<List<String>>()
        val backend = fakeBackend(
            controller = controller,
            displaySizeProvider = { currentSize },
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = currentXml) },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") {
                    ShizukuBinderManager.ShizukuExecResult(
                        0,
                        stdout = "Display #0 (type BUILT_IN):\n  topResumedActivity=ActivityRecord{11a u0 com.example.reader/.ReaderActivity t10}",
                    )
                } else {
                    inputCalls.add(argv)
                    if (inputCalls.size == 1) {
                        currentSize = 2400 to 1080
                        currentXml = landscapeXml
                    }
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        val res = executor.executeActions(
            listOf(
                "tap \"横屏切换\"",
                "tap \"右侧确认\"",
                "scroll down",
                "scroll left",
            ),
        )
        assertEquals(true, res["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(4, inputCalls.size)
        assertEquals(listOf("input", "tap", "200", "240"), inputCalls[0])
        assertEquals("Right-half element (x1 >= 1080) must survive mid-batch rotation", listOf("input", "tap", "1800", "260"), inputCalls[1])
        assertEquals("scroll down must use rotated 2400x1080 geometry", listOf("input", "swipe", "1200", "810", "1200", "270", "340"), inputCalls[2])
        assertEquals("scroll left must use rotated 2400x1080 geometry", listOf("input", "swipe", "1920", "540", "480", "540", "340"), inputCalls[3])

        // Post-batch observation has refreshed the rotated 2400x1080 baseline, so normalized tap scales against it.
        val normalizedRes = executor.executeActions(listOf("tap 0.8 0.5"))
        assertEquals(true, normalizedRes["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("Normalized tap must scale against rotated 2400x1080 bounds", listOf("input", "tap", "1920", "540"), inputCalls[4])
    }

    @Test
    fun executeActions_refreshesLiveBoundsDuringTextLookupFallbackAfterRotation() = runTest {
        val controller = armedController()
        var dumpCount = 0
        var currentSize = 1080 to 2400
        val portraitXml = """
            <hierarchy>
              <node text="加载中" class="android.widget.TextView" package="com.example.reader" clickable="false" enabled="true" bounds="[100,200][400,280]" />
            </hierarchy>
        """.trimIndent()
        val landscapeXml = """
            <hierarchy>
              <node text="横屏提交" class="android.widget.Button" package="com.example.reader" clickable="true" enabled="true" bounds="[1800,300][2200,420]" />
            </hierarchy>
        """.trimIndent()
        val inputCalls = ArrayList<List<String>>()
        val backend = fakeBackend(
            controller = controller,
            displaySizeProvider = {
                if (dumpCount >= 1) currentSize = 2400 to 1080
                currentSize
            },
            xmlProvider = {
                dumpCount++
                val xml = if (dumpCount == 1) portraitXml else landscapeXml
                ShizukuBinderManager.ShizukuXmlDumpResult(xml = xml)
            },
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

        val res = executor.executeActions(listOf("tap \"横屏提交\""))
        assertEquals(true, res["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(listOf("input", "tap", "2000", "360"), inputCalls.single())
    }

    @Test
    fun executeActions_returnsStaleElementWhenDisplayDimensionsChangeBeforeTapById() = runTest {
        val controller = armedController()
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

        // 1. Portrait -> Landscape rotation invalidates #1 even when node bounds match
        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)
        currentSize = 2400 to 1080
        val rotatedStale = executor.executeActions(listOf("tap #1"))
        assertEquals(false, rotatedStale["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, rotatedStale["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("STALE_ELEMENT", rotatedStale["code"]?.jsonPrimitive?.contentOrNull)
        assertTrue(inputCalls.isEmpty())

        // 2. Height-only resize (e.g. split-screen / IME inset) also invalidates #1
        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)
        currentSize = 2400 to 900
        val resizedStale = executor.executeActions(listOf("tap #1"))
        assertEquals(false, resizedStale["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("STALE_ELEMENT", resizedStale["code"]?.jsonPrimitive?.contentOrNull)
        assertTrue(inputCalls.isEmpty())
    }

    @Test
    fun observeScreen_unifiesRoutingForActiveVirtualDisplayMainScreenAndUnavailableVirtualDisplay() = runTest {
        val controller = armedController()
        var dumpDisplay0Calls = 0
        val dumpsysMultiDisplay = """
            Display #0 (type BUILT_IN):
              topResumedActivity=ActivityRecord{10a u0 com.example.home/.HomeActivity t1}
            Display #2 (type VIRTUAL):
              topResumedActivity=ActivityRecord{20b u0 com.example.reader/.ReaderActivity t2}
        """.trimIndent()
        val display0Xml = """<hierarchy><node text="桌面" class="android.widget.TextView" package="com.example.home" enabled="true" bounds="[10,10][200,100]" /></hierarchy>"""
        val backend = fakeBackend(
            controller = controller,
            displaySizeProvider = { id -> if (id > 0) 720 to 1280 else 1080 to 2400 },
            activeDisplay = { null }, // Mirrors production BinderStepBackend which does not override activeDisplayId()
            xmlProvider = { id ->
                if (id == 0) dumpDisplay0Calls++
                ShizukuBinderManager.ShizukuXmlDumpResult(xml = display0Xml)
            },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") ShizukuBinderManager.ShizukuExecResult(0, stdout = dumpsysMultiDisplay)
                else ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        // 1. Without active VirtualDisplay: default -> Display 0; explicit virtual_display -> VIRTUAL_DISPLAY_UNAVAILABLE
        val defaultMain = executor.observeScreen()
        assertEquals(true, defaultMain["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(0, defaultMain["screen"]!!.jsonObject["displayId"]?.jsonPrimitive?.intOrNull)
        assertEquals(ShizukuStepExecutor.MODE_MAIN_SCREEN, defaultMain["screen"]!!.jsonObject["mode"]?.jsonPrimitive?.contentOrNull)

        val dumpsBeforeUnavailable = dumpDisplay0Calls
        val unavailableVd = executor.observeScreen(displayMode = "virtual_display")
        assertEquals(false, unavailableVd["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, unavailableVd["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("VIRTUAL_DISPLAY_UNAVAILABLE", unavailableVd["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("Unavailable virtual_display must not fall back to Display 0", dumpsBeforeUnavailable, dumpDisplay0Calls)

        // 2. With active virtualDisplaySession (displayId = 2) and backend.activeDisplayId() == null:
        attachFakeVirtualDisplaySession(executor, displayId = 2)

        val defaultVd = executor.observeScreen()
        assertEquals(true, defaultVd["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(2, defaultVd["screen"]!!.jsonObject["displayId"]?.jsonPrimitive?.intOrNull)
        assertEquals(ShizukuStepExecutor.MODE_VIRTUAL_DISPLAY, defaultVd["screen"]!!.jsonObject["mode"]?.jsonPrimitive?.contentOrNull)

        val blankVd = executor.observeScreen(displayMode = "   ")
        assertEquals(2, blankVd["screen"]!!.jsonObject["displayId"]?.jsonPrimitive?.intOrNull)

        val explicitMain = executor.observeScreen(displayMode = "MAIN_SCREEN")
        assertEquals(true, explicitMain["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(0, explicitMain["screen"]!!.jsonObject["displayId"]?.jsonPrimitive?.intOrNull)
        assertEquals(ShizukuStepExecutor.MODE_MAIN_SCREEN, explicitMain["screen"]!!.jsonObject["mode"]?.jsonPrimitive?.contentOrNull)

        val explicitVd = executor.observeScreen(displayMode = "VIRTUAL_DISPLAY")
        assertEquals(true, explicitVd["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(2, explicitVd["screen"]!!.jsonObject["displayId"]?.jsonPrimitive?.intOrNull)
        assertEquals(ShizukuStepExecutor.MODE_VIRTUAL_DISPLAY, explicitVd["screen"]!!.jsonObject["mode"]?.jsonPrimitive?.contentOrNull)
    }

    @Test
    fun productionCallers_forwardOptionalDisplayModeWithoutChangingDefaultRouting() = runTest {
        val tempDir = Files.createTempDirectory("osmat-display-routing-").toFile()
        try {
            val controller = armedController()
            val dumpsysMultiDisplay = """
                Display #0 (type BUILT_IN):
                  topResumedActivity=ActivityRecord{10a u0 com.example.home/.HomeActivity t1}
                Display #2 (type VIRTUAL):
                  topResumedActivity=ActivityRecord{20b u0 com.example.reader/.ReaderActivity t2}
            """.trimIndent()
            val display0Xml = """<hierarchy><node text="桌面" class="android.widget.TextView" package="com.example.home" enabled="true" bounds="[10,10][200,100]" /></hierarchy>"""
            val backend = fakeBackend(
                controller = controller,
                displaySizeProvider = { id -> if (id > 0) 720 to 1280 else 1080 to 2400 },
                activeDisplay = { null },
                xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = display0Xml) },
                onExec = { argv ->
                    if (argv.firstOrNull() == "dumpsys") ShizukuBinderManager.ShizukuExecResult(0, stdout = dumpsysMultiDisplay)
                    else ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                },
            )
            val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)
            attachFakeVirtualDisplaySession(executor, displayId = 2)

            val secretKey = SecretKeySpec(ByteArray(32) { 0x42 }, "AES")
            val configStore = SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
            val posixShell = EmbeddedPosixShell(workspaceRoot = tempDir)
            val deps = OnDeviceAgentHelpers.ToolRuntimeDeps(
                configStore = configStore,
                posixShell = posixShell,
                shizukuExecutor = executor,
                nowPlayingController = null,
                magpieClient = null,
                dovetClient = null,
                crossDeviceBridge = null,
            )

            // OnDeviceAgentHelpers phone_screen_observe: default -> VD (2), explicit main_screen -> Display 0
            val (okDefault, rawDefault) = OnDeviceAgentHelpers.executeOnDeviceTool(
                deps, "phone_screen_observe", buildJsonObject {}, "s1", {}, { _, _ -> }, null,
            )
            assertTrue(okDefault)
            assertEquals(2, Json.parseToJsonElement(rawDefault).jsonObject["screen"]!!.jsonObject["displayId"]?.jsonPrimitive?.intOrNull)

            val (okMain, rawMain) = OnDeviceAgentHelpers.executeOnDeviceTool(
                deps, "phone_screen_observe", buildJsonObject { put("display_mode", "main_screen") }, "s1", {}, { _, _ -> }, null,
            )
            assertTrue(okMain)
            assertEquals(0, Json.parseToJsonElement(rawMain).jsonObject["screen"]!!.jsonObject["displayId"]?.jsonPrimitive?.intOrNull)

            // AndroidCrossDeviceBridge incoming observe: default -> VD (2), displayMode / display_mode -> Display 0
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = configStore,
                agentHubClient = AgentHubGatewayClient(configStore = configStore),
                posixShell = posixShell,
                shizukuExecutor = executor,
                nowPlayingController = null,
            )
            bridge.updateConfig(buildJsonObject { put("allowRemoteDeviceControl", true) })

            val remoteDefault = bridge.executeIncomingPhoneCommand("observe", buildJsonObject {})
            assertEquals(true, remoteDefault["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(2, remoteDefault["screen"]!!.jsonObject["displayId"]?.jsonPrimitive?.intOrNull)

            val remoteMainCamel = bridge.executeIncomingPhoneCommand("observe", buildJsonObject { put("displayMode", "main_screen") })
            assertEquals(0, remoteMainCamel["screen"]!!.jsonObject["displayId"]?.jsonPrimitive?.intOrNull)

            val remoteMainSnake = bridge.executeIncomingPhoneCommand("observe", buildJsonObject { put("display_mode", "main_screen") })
            assertEquals(0, remoteMainSnake["screen"]!!.jsonObject["displayId"]?.jsonPrimitive?.intOrNull)

            // After resetCachedState() closes virtualDisplaySession, explicit virtual_display fails fast
            executor.resetCachedState()
            val (okMissing, rawMissing) = OnDeviceAgentHelpers.executeOnDeviceTool(
                deps, "phone_screen_observe", buildJsonObject { put("display_mode", "virtual_display") }, "s1", {}, { _, _ -> }, null,
            )
            assertFalse(okMissing)
            assertEquals("VIRTUAL_DISPLAY_UNAVAILABLE", Json.parseToJsonElement(rawMissing).jsonObject["code"]?.jsonPrimitive?.contentOrNull)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun executeActions_targetsDisplay0AfterMainScreenObserveWhileVirtualDisplayActive() = runTest {
        val controller = armedController()
        val dumpsysMultiDisplay = """
            Display #0 (type BUILT_IN):
              topResumedActivity=ActivityRecord{10a u0 com.example.home/.HomeActivity t1}
            Display #7 (type VIRTUAL):
              topResumedActivity=ActivityRecord{20b u0 com.example.reader/.ReaderActivity t2}
        """.trimIndent()
        val display0Xml = """
            <hierarchy>
              <node text="打开设置" class="android.widget.Button" package="com.example.home" clickable="true" enabled="true" bounds="[100,200][300,280]" />
            </hierarchy>
        """.trimIndent()
        val inputCalls = ArrayList<List<String>>()
        val backend = fakeBackend(
            controller = controller,
            displaySizeProvider = { id -> if (id > 0) 720 to 1280 else 1080 to 2400 },
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = display0Xml) },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") {
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = dumpsysMultiDisplay)
                } else {
                    inputCalls.add(argv)
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)
        attachFakeVirtualDisplaySession(executor, displayId = 7)

        val mainObs = executor.observeScreen(displayMode = ShizukuStepExecutor.MODE_MAIN_SCREEN)
        assertEquals(true, mainObs["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(0, mainObs["screen"]!!.jsonObject["displayId"]?.jsonPrimitive?.intOrNull)

        fun expectedTap(centerX: Int) = buildJsonObject {
            put("displayId", 0)
            put("packageName", "com.example.home")
            put("id", 1)
            put("label", "打开设置")
            put("x", centerX)
            put("y", 240)
        }
        val drift = executor.executeActions(listOf("tap #1"), expectedTap = expectedTap(240))
        assertEquals("STALE_ELEMENT", drift["code"]?.jsonPrimitive?.contentOrNull)
        assertTrue(inputCalls.isEmpty())
        executor.observeScreen(displayMode = ShizukuStepExecutor.MODE_MAIN_SCREEN)
        val tapRes = executor.executeActions(listOf("tap #1"), expectedTap = expectedTap(200))
        assertEquals(true, tapRes["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(0, tapRes["screen"]!!.jsonObject["displayId"]?.jsonPrimitive?.intOrNull)

        val scrollRes = executor.executeActions(listOf("scroll down"))
        assertEquals(true, scrollRes["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(0, scrollRes["screen"]!!.jsonObject["displayId"]?.jsonPrimitive?.intOrNull)

        assertEquals(
            listOf(
                listOf("input", "tap", "200", "240"),
                listOf("input", "swipe", "540", "1800", "540", "600", "340"),
            ),
            inputCalls,
        )

        // Default observeScreen() without displayMode still preserves VirtualDisplay routing
        val defaultObs = executor.observeScreen()
        assertEquals(true, defaultObs["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(7, defaultObs["screen"]!!.jsonObject["displayId"]?.jsonPrimitive?.intOrNull)
    }

    @Test
    fun executeActions_targetsVirtualDisplayAfterDefaultOrVirtualObserveAndResetsCleanly() = runTest {
        val controller = armedController()
        val dumpsysMultiDisplay = """
            Display #0 (type BUILT_IN):
              topResumedActivity=ActivityRecord{10a u0 com.example.home/.HomeActivity t1}
            Display #7 (type VIRTUAL):
              topResumedActivity=ActivityRecord{20b u0 com.example.reader/.ReaderActivity t2}
        """.trimIndent()
        val display0Xml = """<hierarchy><node text="桌面" class="android.widget.TextView" package="com.example.home" enabled="true" bounds="[10,10][200,100]" /></hierarchy>"""
        val inputCalls = ArrayList<List<String>>()
        val backend = fakeBackend(
            controller = controller,
            displaySizeProvider = { id -> if (id > 0) 720 to 1280 else 1080 to 2400 },
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = display0Xml) },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") {
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = dumpsysMultiDisplay)
                } else {
                    inputCalls.add(argv)
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)
        attachFakeVirtualDisplaySession(executor, displayId = 7)

        assertEquals(7, executor.observeScreen()["screen"]!!.jsonObject["displayId"]?.jsonPrimitive?.intOrNull)
        assertEquals(true, executor.executeActions(listOf("scroll down"))["ok"]?.jsonPrimitive?.booleanOrNull)

        assertEquals(7, executor.observeScreen(displayMode = ShizukuStepExecutor.MODE_VIRTUAL_DISPLAY)["screen"]!!.jsonObject["displayId"]?.jsonPrimitive?.intOrNull)
        assertEquals(true, executor.executeActions(listOf("tap 0.5 0.5"))["ok"]?.jsonPrimitive?.booleanOrNull)

        executor.resetCachedState()
        assertEquals(true, executor.executeActions(listOf("scroll down"))["ok"]?.jsonPrimitive?.booleanOrNull)

        assertEquals(
            listOf(
                listOf("input", "-d", "7", "swipe", "360", "960", "360", "320", "340"),
                listOf("input", "-d", "7", "tap", "360", "640"),
                listOf("input", "swipe", "540", "1800", "540", "600", "340"),
            ),
            inputCalls,
        )
    }

    @Test
    fun launchApp_failedAmStartClosesNewlyCreatedVirtualDisplayButKeepsExistingSession() = runTest {
        val controller = armedController()
        var createdCount = 0
        val backend = fakeBackend(
            controller = controller,
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = "<hierarchy />") },
            onExec = { argv ->
                if (argv.firstOrNull() == "am") {
                    ShizukuBinderManager.ShizukuExecResult(exitCode = 1, stderr = "Error: unable to start activity")
                } else {
                    ShizukuBinderManager.ShizukuExecResult(exitCode = 0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(
            context = null,
            backend = backend,
            controller = controller,
            settleDelayMs = 0L,
            virtualDisplayFactory = {
                createdCount++
                createFakeVirtualDisplaySession(displayId = 7)
            },
        )

        val failedNew = executor.launchApp("com.example.reader", displayMode = ShizukuStepExecutor.MODE_VIRTUAL_DISPLAY)
        assertEquals(false, failedNew["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("LAUNCH_FAILED", failedNew["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(1, createdCount)
        assertNull("Newly created VirtualDisplay must be closed and cleared when am start fails", getVirtualDisplaySession(executor))
        assertEquals(
            "VIRTUAL_DISPLAY_UNAVAILABLE",
            executor.observeScreen(displayMode = ShizukuStepExecutor.MODE_VIRTUAL_DISPLAY)["code"]?.jsonPrimitive?.contentOrNull,
        )

        // Pre-existing VirtualDisplay session must not be closed if a later am start fails
        attachFakeVirtualDisplaySession(executor, displayId = 8)
        val failedExisting = executor.launchApp("com.example.reader", displayMode = ShizukuStepExecutor.MODE_VIRTUAL_DISPLAY)
        assertEquals(false, failedExisting["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("LAUNCH_FAILED", failedExisting["code"]?.jsonPrimitive?.contentOrNull)
        assertNotNull("Pre-existing VirtualDisplay session should remain active", getVirtualDisplaySession(executor))
        assertEquals(8, getVirtualDisplaySession(executor)?.displayId)
    }

    @Test
    fun cashierHardFence_onVirtualDisplayClosesSessionInObserveAndExecuteActions() = runTest {
        val controller = armedController()
        val inputCalls = ArrayList<List<String>>()
        val dumpsysCashierVd = """
            Display #0 (type BUILT_IN):
              topResumedActivity=ActivityRecord{10a u0 com.example.home/.HomeActivity t1}
            Display #7 (type VIRTUAL):
              topResumedActivity=ActivityRecord{20b u0 com.eg.android.AlipayGphone/.PayActivity t2}
            Display #9 (type VIRTUAL):
              topResumedActivity=ActivityRecord{30c u0 com.eg.android.AlipayGphone/.PayActivity t3}
        """.trimIndent()
        val backend = fakeBackend(
            controller = controller,
            displaySizeProvider = { id -> if (id > 0) 720 to 1280 else 1080 to 2400 },
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = "<hierarchy />") },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") {
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = dumpsysCashierVd)
                } else {
                    inputCalls.add(argv)
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        // 1. observeInternal path (observeScreen)
        attachFakeVirtualDisplaySession(executor, displayId = 7)
        val blockedObs = executor.observeScreen(displayMode = ShizukuStepExecutor.MODE_VIRTUAL_DISPLAY)
        assertEquals(false, blockedObs["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("CASHIER_HARD_FENCE_BLOCKED", blockedObs["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, blockedObs["requiresMainScreenHandoff"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, blockedObs["screen"]!!.jsonObject["redacted"]?.jsonPrimitive?.booleanOrNull)
        assertNull("observeInternal must close VirtualDisplay on CashierHardFence handoff", getVirtualDisplaySession(executor))
        assertEquals(
            "VIRTUAL_DISPLAY_UNAVAILABLE",
            executor.observeScreen(displayMode = ShizukuStepExecutor.MODE_VIRTUAL_DISPLAY)["code"]?.jsonPrimitive?.contentOrNull,
        )

        // 2. captureAndVerifyLiveScreen path (executeActions)
        attachFakeVirtualDisplaySession(executor, displayId = 9)
        val blockedAct = executor.executeActions(listOf("scroll down"))
        assertEquals(false, blockedAct["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("CASHIER_HARD_FENCE_BLOCKED", blockedAct["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, blockedAct["requiresMainScreenHandoff"]?.jsonPrimitive?.booleanOrNull)
        assertTrue("No input command may be dispatched when CashierHardFence blocks", inputCalls.isEmpty())
        assertNull("captureAndVerifyLiveScreen must close VirtualDisplay on CashierHardFence handoff", getVirtualDisplaySession(executor))
        assertEquals(
            "VIRTUAL_DISPLAY_UNAVAILABLE",
            executor.observeScreen(displayMode = ShizukuStepExecutor.MODE_VIRTUAL_DISPLAY)["code"]?.jsonPrimitive?.contentOrNull,
        )
    }

    @Test
    fun resolvePhysicalDisplaySize_prefersMaximumWindowBoundsOnApi30PlusAndRealMetricsOnApi26To29() {
        var realMetricsCalled = false
        var fallbackCalled = false
        val api30Size = ShizukuDisplayInspector.resolvePhysicalDisplaySize(
            sdkInt = Build.VERSION_CODES.R,
            maximumWindowBounds = { 1080 to 2400 },
            realDisplayMetrics = {
                realMetricsCalled = true
                1080 to 2340
            },
            fallbackDisplayMetrics = {
                fallbackCalled = true
                1080 to 2220
            },
        )
        assertEquals(1080 to 2400, api30Size)
        assertFalse("API 30+ should not query getRealMetrics when maximumWindowMetrics is valid", realMetricsCalled)
        assertFalse("API 30+ should not query fallback displayMetrics when maximumWindowMetrics is valid", fallbackCalled)

        var maxBoundsCalledOnApi29 = false
        val api29Size = ShizukuDisplayInspector.resolvePhysicalDisplaySize(
            sdkInt = Build.VERSION_CODES.Q,
            maximumWindowBounds = {
                maxBoundsCalledOnApi29 = true
                1080 to 2400
            },
            realDisplayMetrics = { 1080 to 2340 },
            fallbackDisplayMetrics = { 1080 to 2160 },
        )
        assertEquals(1080 to 2340, api29Size)
        assertFalse("API 26-29 must not call API 30+ maximumWindowBounds", maxBoundsCalledOnApi29)

        val api26Landscape = ShizukuDisplayInspector.resolvePhysicalDisplaySize(
            sdkInt = Build.VERSION_CODES.O,
            maximumWindowBounds = { error("should not be invoked on API 26") },
            realDisplayMetrics = { 2400 to 1080 },
            fallbackDisplayMetrics = { 2200 to 1080 },
        )
        assertEquals(2400 to 1080, api26Landscape)
    }

    @Test
    fun resolvePhysicalDisplaySize_fallsBackDeterministicallyOnNullThrowOrNonPositiveBounds() {
        // API 30+ throwing or returning non-positive bounds falls through to Display.getRealMetrics
        assertEquals(
            1080 to 2400,
            ShizukuDisplayInspector.resolvePhysicalDisplaySize(
                sdkInt = Build.VERSION_CODES.TIRAMISU,
                maximumWindowBounds = { throw IllegalStateException("non-visual context") },
                realDisplayMetrics = { 1080 to 2400 },
                fallbackDisplayMetrics = { 1080 to 2220 },
            ),
        )
        assertEquals(
            1080 to 2340,
            ShizukuDisplayInspector.resolvePhysicalDisplaySize(
                sdkInt = Build.VERSION_CODES.R,
                maximumWindowBounds = { 0 to 2400 },
                realDisplayMetrics = { 1080 to 2340 },
                fallbackDisplayMetrics = { 1080 to 2160 },
            ),
        )
        // Missing/non-positive real metrics fall through to resources.displayMetrics
        assertEquals(
            1080 to 2220,
            ShizukuDisplayInspector.resolvePhysicalDisplaySize(
                sdkInt = Build.VERSION_CODES.R,
                maximumWindowBounds = { null },
                realDisplayMetrics = { 1080 to -1 },
                fallbackDisplayMetrics = { 1080 to 2220 },
            ),
        )
        // All providers unavailable or non-positive -> final 1080x2400 fallback
        assertEquals(
            1080 to 2400,
            ShizukuDisplayInspector.resolvePhysicalDisplaySize(
                sdkInt = Build.VERSION_CODES.P,
                maximumWindowBounds = { null },
                realDisplayMetrics = { throw SecurityException("display service unavailable") },
                fallbackDisplayMetrics = { 0 to 0 },
            ),
        )
    }

    @Test
    fun executeActions_preservesAndAccuratelyTapsBottomBarNodeBetweenUsableAndPhysicalHeight() = runTest {
        val controller = armedController()
        val physicalSize = ShizukuDisplayInspector.resolvePhysicalDisplaySize(
            sdkInt = Build.VERSION_CODES.R,
            maximumWindowBounds = { 1080 to 2400 },
            realDisplayMetrics = { 1080 to 2400 },
            fallbackDisplayMetrics = { 1080 to 2220 }, // app-usable height excluding navigation bar
        )
        val bottomBarXml = """
            <hierarchy>
              <node text="跨边界标签" class="android.widget.Button" package="com.example.reader" clickable="true" enabled="true" bounds="[40,2180][340,2280]" />
              <node text="底部提交" class="android.widget.Button" package="com.example.reader" clickable="true" enabled="true" bounds="[400,2240][700,2360]" />
            </hierarchy>
        """.trimIndent()
        val inputCalls = ArrayList<List<String>>()
        val backend = fakeBackend(
            controller = controller,
            displaySizeProvider = { physicalSize },
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = bottomBarXml) },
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

        val obs = executor.observeScreen()
        assertEquals(true, obs["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(2400, obs["screen"]!!.jsonObject["height"]?.jsonPrimitive?.intOrNull)
        assertEquals(2, obs["screen"]!!.jsonObject["totalElements"]?.jsonPrimitive?.intOrNull)

        val tapRes = executor.executeActions(listOf("tap \"跨边界标签\"", "tap \"底部提交\""))
        assertEquals(true, tapRes["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(
            listOf(
                listOf("input", "tap", "190", "2230"),
                listOf("input", "tap", "550", "2300"),
            ),
            inputCalls,
        )
    }
}
