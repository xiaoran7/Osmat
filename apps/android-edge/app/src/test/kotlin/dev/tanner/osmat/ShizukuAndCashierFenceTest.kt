package dev.tanner.osmat

import android.text.InputType
import dev.tanner.osmat.keepalive.OnDeviceFileAndSkillTools
import dev.tanner.osmat.privilege.CashierHardFence
import dev.tanner.osmat.privilege.HeraldAssistService
import dev.tanner.osmat.privilege.OsmatAssistSession
import dev.tanner.osmat.privilege.ShizukuBinderManager
import dev.tanner.osmat.privilege.ShizukuController
import dev.tanner.osmat.privilege.ShizukuShellUserService
import dev.tanner.osmat.privilege.ShizukuStepExecutor
import dev.tanner.osmat.privilege.ShizukuUiTreeParser
import dev.tanner.osmat.security.BiometricGuard
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.charset.StandardCharsets
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/**
 * Canonical JVM unit suite for Android privilege boundaries:
 * [CashierHardFence], [ShizukuController], [ShizukuUiTreeParser], [ShizukuStepExecutor],
 * [ShizukuShellUserService], [OsmatAssistSession], and [BiometricGuard].
 *
 * Author: Tanner
 */
class ShizukuAndCashierFenceTest {

    private fun generateEcKeyPair(): KeyPair = KeyPairGenerator.getInstance("EC").apply {
        initialize(ECGenParameterSpec("secp256r1"))
    }.generateKeyPair()

    private fun signBytes(kp: KeyPair, payload: ByteArray): ByteArray =
        Signature.getInstance("SHA256withECDSA").run {
            initSign(kp.private)
            update(payload)
            sign()
        }

    private fun signHex(kp: KeyPair, payload: ByteArray): String =
        signBytes(kp, payload).joinToString("") { "%02x".format(it) }

    private fun fakeBackend(
        controller: ShizukuController,
        keyguardLocked: () -> Boolean = { false },
        binderAlive: () -> Boolean = { true },
        permissionGranted: () -> Boolean = { true },
        activeDisplay: () -> Int? = { null },
        xmlProvider: () -> ShizukuBinderManager.ShizukuXmlDumpResult,
        screenshotBytes: ByteArray = ByteArray(0),
        launchComponent: Pair<String, String> = "com.taobao.taobao" to "com.taobao.taobao/.MainActivity",
        onExec: (List<String>) -> ShizukuBinderManager.ShizukuExecResult = {
            ShizukuBinderManager.ShizukuExecResult(exitCode = 0, stdout = "ok")
        },
    ): ShizukuStepExecutor.StepBackend = object : ShizukuStepExecutor.StepBackend {
        override fun refreshStatus() = ShizukuBinderManager.ShizukuStatusSnapshot(
            installed = true,
            binderAlive = binderAlive(),
            version = 13,
            uid = 2000,
            privilegeMode = "adb_shell",
            permissionGranted = permissionGranted(),
            serviceBound = binderAlive() && permissionGranted(),
            armed = controller.isArmed,
            armMode = controller.armMode,
            keyguardLocked = keyguardLocked(),
            virtualDisplayId = activeDisplay(),
            lastError = null,
        )

        override suspend fun dumpUiXml(displayId: Int) = xmlProvider()
        override suspend fun captureScreenshotBytes(displayId: Int) = screenshotBytes
        override suspend fun exec(argv: List<String>, timeoutMs: Long, idempotent: Boolean) = onExec(argv)
        override suspend fun setClipboardText(text: String) = true
        override fun resolveLaunchComponent(query: String) = launchComponent
        override fun displaySize(displayId: Int) = 1080 to 2400
        override fun activeDisplayId(): Int? = activeDisplay()
    }

    @Test
    fun cashierHardFence_blocksFinancialPackagesEmbeddedSdksPasswordAndPaymentTextWhileAllowingBrowsing() {
        val alipay = CashierHardFence.evaluateScreen(
            packageName = "com.eg.android.AlipayGphone",
            activityName = "com.alipay.mobile.quinox.LauncherActivity",
            visibleTexts = listOf("首页"),
            hasPasswordNode = false,
        )
        assertTrue(alipay.blocked)
        assertTrue(alipay.requiresMainScreenHandoff)
        assertEquals("FINANCIAL_PACKAGE_BLOCKED", alipay.reasonCode)

        val wechatPay = CashierHardFence.evaluateScreen(
            packageName = "com.tencent.mm",
            activityName = "com.tencent.mm.plugin.wallet_index.ui.WalletBrandUI",
            visibleTexts = listOf("商户订单"),
            hasPasswordNode = false,
        )
        assertTrue(wechatPay.blocked)
        assertTrue(wechatPay.requiresMainScreenHandoff)

        val passwordNode = CashierHardFence.evaluateScreen(
            packageName = "com.taobao.taobao",
            activityName = "com.taobao.tao.TBMainActivity",
            visibleTexts = listOf("安全校验"),
            hasPasswordNode = true,
        )
        assertTrue(passwordNode.blocked)
        assertEquals("PASSWORD_NODE_DETECTED", passwordNode.reasonCode)
        assertTrue(passwordNode.requiresMainScreenHandoff)

        val payBtn = CashierHardFence.evaluateScreen(
            packageName = "com.jingdong.app.mall",
            activityName = "com.jd.lib.settlement.FillOrderActivity",
            visibleTexts = listOf("实付款 ¥239.00", "立即支付"),
            hasPasswordNode = false,
        )
        assertTrue(payBtn.blocked)
        assertEquals("PAYMENT_EXECUTION_TEXT_DETECTED", payBtn.reasonCode)
        assertEquals("立即支付", payBtn.matchedSignal)

        // Embedded payment SDK & WeChat transfer/red-packet activities across host apps
        for ((pkg, act) in listOf(
            "com.sankuai.meituan" to "com.alipay.sdk.app.H5PayActivity",
            "com.taobao.taobao" to "com.taobao.cashier.CashierActivity",
            "com.jingdong.app.mall" to "com.jingdong.app.mall.wxapi.WXPayEntryActivity",
            "com.xingin.xhs" to "com.xingin.pay.PayActivity",
            "com.tencent.mm" to "com.tencent.mm.plugin.luckymoney.ui.LuckyMoneyPrepareUI",
        )) {
            val v = CashierHardFence.evaluateScreen(pkg, act, listOf("订单详情"), hasPasswordNode = false)
            assertTrue("Expected $pkg / $act to be blocked", v.blocked)
        }

        // Bank & financial packages
        for (bankPkg in listOf(
            "com.webank.wemoney",
            "com.mybank.android.phone",
            "com.abchina.mobilebank",
            "com.cebbank.mobile.cemb",
            "com.pingan.paces.ccms",
            "com.cib.cibmb",
            "com.cgbchina.xpt",
            "com.jd.jrapp",
            "com.paypal.android.p2pmobile",
        )) {
            val v = CashierHardFence.evaluateScreen(bankPkg, null, emptyList(), hasPasswordNode = false)
            assertTrue("Expected $bankPkg to be blocked", v.blocked)
            assertEquals("FINANCIAL_PACKAGE_BLOCKED", v.reasonCode)
        }

        // Spaced, zero-width-space, expanded, and currency-suffixed payment execution phrases
        for (phrase in listOf(
            "立 即 支 付", "确\u200B认 转 账", "立即付款", "刷脸支付", "极速支付",
            "去支付", "去付款", "一键支付", "先用后付", "塞钱进红包", "请输入支付密码", "安全键盘",
            "支付 ¥29.90", "付款￥100", "去支付 $12.50", "免密支付 ¥9.9",
        )) {
            val v = CashierHardFence.evaluateScreen("com.taobao.taobao", null, listOf(phrase), hasPasswordNode = false)
            assertTrue("Expected '$phrase' to be blocked", v.blocked)
            assertEquals("PAYMENT_EXECUTION_TEXT_DETECTED", v.reasonCode)
        }

        // Passive shopping / unpaid summary screens remain permitted
        val passiveBrowse = CashierHardFence.evaluateScreen(
            packageName = "com.taobao.taobao",
            activityName = "com.taobao.android.detail.wrapper.activity.DetailActivity",
            visibleTexts = listOf("搜索商品", "领券", "比价", "加入购物车", "待付款 ¥88.00"),
            hasPasswordNode = false,
        )
        assertFalse(passiveBrowse.blocked)
        assertNull(passiveBrowse.reasonCode)
        assertFalse(passiveBrowse.requiresMainScreenHandoff)
    }

    @Test
    fun shizukuController_enforcesEcdsaArmingIdleTtlLockscreenDisplayIsolationAndNormalizedScaling() {
        var keyguardLocked = false
        var fakeNowMs = 1_765_000_000_000L
        val kp = generateEcKeyPair()
        val controller = ShizukuController(
            isKeyguardLockedProvider = { keyguardLocked },
            hardwarePublicKeyProvider = { kp.public },
            armIdleTtlMs = 15 * 60 * 1000L,
            clockMs = { fakeNowMs },
        )
        val clearFence = CashierHardFence.evaluateScreen(
            packageName = "com.chaoxing.mobile",
            activityName = ".PlayerActivity",
            visibleTexts = listOf("下一节"),
            hasPasswordNode = false,
        )

        // 1. Default armed == false; tap rejected when disarmed
        assertFalse(controller.isArmed)
        val disarmedRes = controller.evaluateOrDispatchTap(2, 0.5, 0.25, 720, 1280, clearFence)
        assertFalse(disarmedRes.ok)
        assertEquals("SHIZUKU_DISARMED", disarmedRes.code)
        assertEquals(2, disarmedRes.displayId)

        // 2. Display 0 XML dump allowed; VirtualDisplay strictly forbidden
        assertTrue(controller.canDumpUiXml(displayId = 0))
        assertFalse(controller.canDumpUiXml(displayId = 2))

        // 3. Real StrongBox/TEE SHA256withECDSA verification (short & forged hex rejected)
        assertFalse(controller.armWithSignature("short_sig"))
        val badChallenge = controller.issueArmChallenge()
        assertFalse(controller.armWithSignature("a1b2c3d4".repeat(8)))
        assertTrue(badChallenge.challengeBytes.isNotEmpty())
        val challenge = controller.issueArmChallenge()
        assertTrue(controller.armWithSignature(signHex(kp, challenge.challengeBytes)))
        assertTrue(controller.isArmed)

        // 4. Cashier fence takes priority even when armed
        val blockedFence = CashierHardFence.evaluateScreen(
            packageName = "com.eg.android.AlipayGphone",
            activityName = null,
            visibleTexts = emptyList(),
            hasPasswordNode = false,
        )
        val fencedRes = controller.evaluateOrDispatchTap(2, 0.5, 0.25, 720, 1280, blockedFence)
        assertFalse(fencedRes.ok)
        assertEquals("CASHIER_HARD_FENCE_BLOCKED", fencedRes.code)

        // 5. Lockscreen boundary -> USER_UNLOCK_REQUIRED
        keyguardLocked = true
        val lockedRes = controller.evaluateOrDispatchTap(2, 0.5, 0.25, 720, 1280, clearFence)
        assertFalse(lockedRes.ok)
        assertEquals("USER_UNLOCK_REQUIRED", lockedRes.code)
        assertEquals(2, lockedRes.displayId)

        // 6. Resolution-independent [0.5, 0.25] scaling on 1080x2400 and 720x1280 without Display-0 fallback
        keyguardLocked = false
        val mainTap = controller.evaluateOrDispatchTap(0, 0.5, 0.25, 1080, 2400, clearFence)
        assertTrue(mainTap.ok)
        assertEquals("TAP_READY", mainTap.code)
        assertEquals(0, mainTap.displayId)
        assertEquals(540, mainTap.targetX)
        assertEquals(600, mainTap.targetY)
        assertEquals("input -d 0 tap 540 600", mainTap.detail)

        val vscreenTap = controller.evaluateOrDispatchTap(2, 0.5, 0.25, 720, 1280, clearFence)
        assertTrue(vscreenTap.ok)
        assertEquals("TAP_READY", vscreenTap.code)
        assertEquals(2, vscreenTap.displayId)
        assertEquals(360, vscreenTap.targetX)
        assertEquals(320, vscreenTap.targetY)
        assertEquals("input -d 2 tap 360 320", vscreenTap.detail)

        val outOfBounds = controller.evaluateOrDispatchTap(2, 1.4, 0.25, 720, 1280, clearFence)
        assertFalse(outOfBounds.ok)
        assertEquals(2, outOfBounds.displayId)

        val phantomCmd = controller.buildPhantomProcessCheckCommand()
        assertTrue(phantomCmd.contains("device_config get activity_manager max_phantom_processes"))
        assertTrue(phantomCmd.contains("settings get global settings_enable_monitor_phantom_processes"))

        // 7. 15-minute idle TTL renewed by activity and auto-disarmed fail-closed after >15m idle
        fakeNowMs += 10 * 60 * 1000L
        controller.touchArmedActivity()
        fakeNowMs += 10 * 60 * 1000L
        assertTrue(controller.isArmed)
        fakeNowMs += 6 * 60 * 1000L
        assertFalse(controller.isArmed)
        assertEquals("disarmed", controller.armMode)

        // Re-arm and explicitly disarm
        val ch2 = controller.issueArmChallenge()
        assertTrue(controller.armWithSignature(signHex(kp, ch2.challengeBytes)))
        controller.disarm()
        assertFalse(controller.isArmed)
    }

    @Test
    fun shizukuUiTreeParser_ranks60ElementsClampsBoundsDecodesUnicodeAndRetainsOverflowLabels() {
        val extraNodes = (1..65).joinToString("") { idx ->
            val y1 = 100 + idx * 10
            val y2 = y1 + 8
            """<node index="$idx" text="Static Item $idx" class="android.widget.TextView" package="dev.tanner.demo" clickable="false" enabled="true" bounds="[10,$y1][300,$y2]" />"""
        }
        val xml = """
            <?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
            <hierarchy rotation="0">
              <node text="" content-desc="" class="android.view.View" package="dev.tanner.demo" focused="true" clickable="false" enabled="true" bounds="[0,0][100,40]" />
              $extraNodes
              <node text="Search Products" content-desc="Search" class="android.widget.Button" package="dev.tanner.demo" clickable="true" enabled="true" bounds="[-30,40][1120,120]" />
              <node text="Keyword Input" class="android.widget.EditText" package="dev.tanner.demo" clickable="true" editable="true" enabled="true" bounds="[40,130][1040,210]" />
              <node text="Offscreen" class="android.widget.Button" package="dev.tanner.demo" clickable="true" enabled="true" bounds="[1200,2500][1400,2600]" />
            </hierarchy>
        """.trimIndent()

        val parsed = ShizukuUiTreeParser.parse(xml = xml, width = 1080, height = 2400, displayId = 0, mode = "main_screen")
        assertEquals("dev.tanner.demo", parsed.packageName)
        assertEquals(60, parsed.elements.size)
        assertEquals(68, parsed.totalElements)
        assertEquals((1..60).toList(), parsed.elements.map { it.id })

        val first = parsed.findById(1)
        assertNotNull(first)
        assertTrue(first!!.editable)
        assertEquals("Keyword Input", first.text)
        assertEquals("EditText", first.cls)

        val second = parsed.findById(2)
        assertNotNull(second)
        assertTrue(second!!.clickable)
        assertFalse(second.editable)
        assertEquals("Search Products", second.text)
        assertEquals(listOf(0, 40, 1080, 120), second.bounds)
        assertEquals(540, second.centerX)
        assertEquals(80, second.centerY)

        assertEquals(2, parsed.findByText("search products")?.id)
        assertEquals(1, parsed.findByText("keyword")?.id)
        assertNull(parsed.findByText("Offscreen"))

        // Supplementary Unicode XML entities (> 0xFFFF) & '%' excluded from direct ASCII input
        val unicodeXml = """<hierarchy><node text="Pay &#x1F4B0; &#128640;" class="android.widget.Button" package="dev.tanner.demo" clickable="true" enabled="true" bounds="[0,0][200,100]" /></hierarchy>"""
        assertEquals("Pay \uD83D\uDCB0 \uD83D\uDE80", ShizukuUiTreeParser.parse(unicodeXml).elements.single().text)
        assertFalse(ShizukuStepExecutor.isDirectAsciiSafe("100%s"))
        assertTrue(ShizukuStepExecutor.isDirectAsciiSafe("hello world"))

        // Top-60 truncation must NOT hide node #63 payment phrase from CashierHardFence
        val sixtyTwoButtons = (1..62).joinToString("") { idx ->
            val y = 10 + idx * 12
            """<node text="Item $idx" class="android.widget.Button" package="com.taobao.taobao" clickable="true" enabled="true" bounds="[10,$y][300,${y + 10}]" />"""
        }
        val overflowXml = """
            <hierarchy>
              $sixtyTwoButtons
              <node text="立即付款" class="android.widget.TextView" package="com.taobao.taobao" clickable="false" enabled="true" bounds="[10,2200][400,2260]" />
            </hierarchy>
        """.trimIndent()
        val parsedOverflow = ShizukuUiTreeParser.parse(overflowXml)
        assertEquals(60, parsedOverflow.elements.size)
        val overflowVerdict = CashierHardFence.evaluateScreen(
            parsedOverflow.packageName,
            parsedOverflow.activity,
            parsedOverflow.allVisibleLabels(),
            parsedOverflow.hasPasswordNode,
            parsedOverflow.allPackages(),
        )
        assertTrue(overflowVerdict.blocked)
        assertEquals("立即付款", overflowVerdict.matchedSignal)
    }

    @Test
    fun shizukuStepExecutor_enforcesPreflightStaleElementSha256DedupAndMidBatchCashierHalt() = runTest {
        var keyguardLocked = false
        var binderAlive = true
        var permGranted = true
        var currentXml = """
            <hierarchy>
              <node text="加入购物车" class="android.widget.Button" package="com.taobao.taobao" clickable="true" enabled="true" bounds="[100,200][300,280]" />
              <node text="领券" class="android.widget.Button" package="com.taobao.taobao" clickable="true" enabled="true" bounds="[400,200][600,280]" />
            </hierarchy>
        """.trimIndent()
        val inputCalls = ArrayList<List<String>>()
        var navigateToCashierOnExec = false
        val dummyJpeg = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0x01, 0x02, 0x03)

        val controller = ShizukuController(isKeyguardLockedProvider = { keyguardLocked })
        val backend = fakeBackend(
            controller = controller,
            keyguardLocked = { keyguardLocked },
            binderAlive = { binderAlive },
            permissionGranted = { permGranted },
            xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = currentXml) },
            screenshotBytes = dummyJpeg,
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") {
                    ShizukuBinderManager.ShizukuExecResult(exitCode = 0, stdout = "")
                } else {
                    inputCalls.add(argv)
                    if (navigateToCashierOnExec) {
                        currentXml = """<hierarchy><node text="输入支付密码" password="true" package="com.taobao.taobao" enabled="true" bounds="[100,800][900,900]" /></hierarchy>"""
                    }
                    ShizukuBinderManager.ShizukuExecResult(exitCode = 0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        // 1. Disarmed preflight
        val disarmed = executor.executeActions(listOf("tap #1"))
        assertEquals(false, disarmed["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("SHIZUKU_DISARMED", disarmed["code"]?.jsonPrimitive?.content)

        // 2. Arm with real EC P-256 signature & check lockscreen / binder / permission preflight codes
        val kp = generateEcKeyPair()
        val armChallenge = controller.issueArmChallenge()
        assertTrue(controller.armWithVerifiedSignature(signBytes(kp, armChallenge.challengeBytes), armChallenge.challengeBytes, kp.public))

        keyguardLocked = true
        assertEquals("USER_UNLOCK_REQUIRED", executor.executeActions(listOf("tap #1"))["code"]?.jsonPrimitive?.content)
        keyguardLocked = false
        binderAlive = false
        assertEquals("SHIZUKU_NOT_RUNNING", executor.observeScreen()["code"]?.jsonPrimitive?.content)
        binderAlive = true
        permGranted = false
        assertEquals("SHIZUKU_PERMISSION_NEEDED", executor.observeScreen()["code"]?.jsonPrimitive?.content)
        permGranted = true

        // 3. Screenshot SHA-256 deduplication
        val obs1 = executor.observeScreen(includeScreenshot = true)
        assertEquals(true, obs1["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(false, obs1["screenshotUnchanged"]?.jsonPrimitive?.booleanOrNull)
        assertNotNull(obs1["screenshotBase64"])

        val obs2 = executor.observeScreen(includeScreenshot = true)
        assertEquals(true, obs2["screenshotUnchanged"]?.jsonPrimitive?.booleanOrNull)
        assertNull(obs2["screenshotBase64"])

        // 4. STALE_ELEMENT when tapping #1 then #2 in one batch without re-observing
        val stale = executor.executeActions(listOf("tap #1", "tap #2"))
        assertEquals(false, stale["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("STALE_ELEMENT", stale["code"]?.jsonPrimitive?.content)

        // 5. Mid-batch navigation onto password/cashier screen halts BEFORE step 2 dispatches input
        inputCalls.clear()
        navigateToCashierOnExec = true
        val batchRes = executor.executeActions(listOf("tap 250 250", "type \"123456\""))
        assertEquals(false, batchRes["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("CASHIER_HARD_FENCE_BLOCKED", batchRes["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("Step 2 input must never fire after step 1 enters cashier screen", 1, inputCalls.size)
    }

    @Test
    fun shizukuStepExecutor_refreshesDisplay0TopActivityAndFailsClosedOnDumpFailureOrVirtualDisplay() = runTest {
        val kp = generateEcKeyPair()
        val controller = ShizukuController(hardwarePublicKeyProvider = { kp.public })
        val ch = controller.issueArmChallenge()
        assertTrue(controller.armWithSignature(signHex(kp, ch.challengeBytes)))

        var dumpOk = true
        var activeDisplay: Int? = null
        var dumpsysTop = """
            Display #0 (type BUILT_IN):
              topResumedActivity=ActivityRecord{11a u0 com.tencent.mm/.ui.LauncherUI t10}
        """.trimIndent()
        val wechatXml = """<hierarchy><node text="转账给朋友" class="android.widget.TextView" package="com.tencent.mm" clickable="true" enabled="true" bounds="[100,200][400,300]" /></hierarchy>"""

        val inputCalls = ArrayList<List<String>>()
        val backend = fakeBackend(
            controller = controller,
            activeDisplay = { activeDisplay },
            xmlProvider = {
                if (dumpOk) ShizukuBinderManager.ShizukuXmlDumpResult(xml = wechatXml)
                else ShizukuBinderManager.ShizukuXmlDumpResult(error = "UI_DUMP_TIMEOUT")
            },
            launchComponent = "com.tencent.mm" to "com.tencent.mm/.ui.LauncherUI",
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") ShizukuBinderManager.ShizukuExecResult(0, stdout = dumpsysTop)
                else {
                    inputCalls.add(argv)
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)
        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)

        // 1. Display 0 WeChat LauncherUI -> RemittanceUI caught without manual resetCachedState()
        dumpsysTop = """
            Display #0 (type BUILT_IN):
              topResumedActivity=ActivityRecord{22b u0 com.tencent.mm/.plugin.remittance.ui.RemittanceUI t10}
        """.trimIndent()
        val remitRes = executor.executeActions(listOf("tap 200 250"))
        assertEquals(false, remitRes["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("CASHIER_HARD_FENCE_BLOCKED", remitRes["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("WECHAT_PAY_ACTIVITY_BLOCKED", remitRes["reasonCode"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, remitRes["requiresMainScreenHandoff"]?.jsonPrimitive?.booleanOrNull)
        assertTrue("No input command may execute on RemittanceUI", inputCalls.isEmpty())

        // 2. Display 0 UI dump failure -> Fail-Closed UNVERIFIED_MAIN_DISPLAY_SURFACE (recoverable = true)
        dumpsysTop = """
            Display #0 (type BUILT_IN):
              topResumedActivity=ActivityRecord{33c u0 com.taobao.taobao/.MainActivity t11}
        """.trimIndent()
        dumpOk = false
        val dumpFailRes = executor.executeActions(listOf("tap 500 500"))
        assertEquals(false, dumpFailRes["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, dumpFailRes["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("UNVERIFIED_MAIN_DISPLAY_SURFACE", dumpFailRes["code"]?.jsonPrimitive?.contentOrNull)
        assertTrue("No input command may execute when Display 0 dump fails", inputCalls.isEmpty())

        // 3. VirtualDisplay (displayId = 2) fails closed when top activity is unknown or financial
        dumpOk = true
        activeDisplay = 2
        dumpsysTop = ""
        val vdUnknown = executor.executeActions(listOf("tap 0.5 0.5"))
        assertEquals("CASHIER_HARD_FENCE_BLOCKED", vdUnknown["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("VIRTUAL_DISPLAY_UNVERIFIED_SURFACE", vdUnknown["reasonCode"]?.jsonPrimitive?.contentOrNull)

        dumpsysTop = """
            Display #2 (type VIRTUAL):
              topResumedActivity=ActivityRecord{9a1b u0 com.eg.android.AlipayGphone/.AlipayLogin t77}
        """.trimIndent()
        val vdAlipay = executor.executeActions(listOf("tap 0.5 0.5"))
        assertEquals("CASHIER_HARD_FENCE_BLOCKED", vdAlipay["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("FINANCIAL_PACKAGE_BLOCKED", vdAlipay["reasonCode"]?.jsonPrimitive?.contentOrNull)
        assertTrue("No input command may execute on fenced/unverified VirtualDisplay", inputCalls.isEmpty())
    }

    @Test
    fun shizukuStepExecutor_verifiesFallbackTextTapWaitTransitionAndStaleElementForegroundChange() = runTest {
        val kp = generateEcKeyPair()
        val controller = ShizukuController(hardwarePublicKeyProvider = { kp.public })
        val ch = controller.issueArmChallenge()
        assertTrue(controller.armWithSignature(signHex(kp, ch.challengeBytes)))

        val safeXml = """<hierarchy><node text="加入购物车" class="android.widget.Button" package="com.taobao.taobao" clickable="true" enabled="true" bounds="[100,200][300,280]" /></hierarchy>"""
        val payXml = """<hierarchy><node text="立即支付" class="android.widget.Button" package="com.taobao.taobao" clickable="true" enabled="true" bounds="[100,200][300,280]" /></hierarchy>"""
        val pwdXml = """<hierarchy><node text="Confirm" password="true" class="android.widget.EditText" package="com.taobao.taobao" clickable="true" enabled="true" bounds="[100,200][300,280]" /></hierarchy>"""

        var dumpsysTop = """
            Display #0 (type BUILT_IN):
              topResumedActivity=ActivityRecord{11a u0 com.taobao.taobao/.MainActivity t10}
        """.trimIndent()
        var xmlQueue = ArrayDeque<ShizukuBinderManager.ShizukuXmlDumpResult>()
        val inputCalls = ArrayList<List<String>>()
        val backend = fakeBackend(
            controller = controller,
            xmlProvider = { xmlQueue.removeFirstOrNull() ?: ShizukuBinderManager.ShizukuXmlDumpResult(xml = safeXml) },
            onExec = { argv ->
                if (argv.firstOrNull() == "dumpsys") ShizukuBinderManager.ShizukuExecResult(0, stdout = dumpsysTop)
                else {
                    inputCalls.add(argv)
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                }
            },
        )
        val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)

        // 1. tap "立即支付" fallback capture onto payment screen -> CASHIER_HARD_FENCE_BLOCKED
        xmlQueue = ArrayDeque(listOf(
            ShizukuBinderManager.ShizukuXmlDumpResult(xml = safeXml),
            ShizukuBinderManager.ShizukuXmlDumpResult(xml = payXml),
        ))
        val payFallbackRes = executor.executeActions(listOf("tap \"立即支付\""))
        assertEquals(false, payFallbackRes["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("CASHIER_HARD_FENCE_BLOCKED", payFallbackRes["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("PAYMENT_EXECUTION_TEXT_DETECTED", payFallbackRes["reasonCode"]?.jsonPrimitive?.contentOrNull)
        assertTrue(inputCalls.isEmpty())

        // 2. tap "Confirm" fallback capture onto password screen -> PASSWORD_NODE_DETECTED
        xmlQueue = ArrayDeque(listOf(
            ShizukuBinderManager.ShizukuXmlDumpResult(xml = safeXml),
            ShizukuBinderManager.ShizukuXmlDumpResult(xml = pwdXml),
        ))
        val pwdFallbackRes = executor.executeActions(listOf("tap \"Confirm\""))
        assertEquals(false, pwdFallbackRes["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("CASHIER_HARD_FENCE_BLOCKED", pwdFallbackRes["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("PASSWORD_NODE_DETECTED", pwdFallbackRes["reasonCode"]?.jsonPrimitive?.contentOrNull)
        assertTrue(inputCalls.isEmpty())

        // 3. tap "Confirm" fallback Display 0 XML dump failure -> UNVERIFIED_MAIN_DISPLAY_SURFACE (recoverable = true)
        xmlQueue = ArrayDeque(listOf(
            ShizukuBinderManager.ShizukuXmlDumpResult(xml = safeXml),
            ShizukuBinderManager.ShizukuXmlDumpResult(error = "UI_DUMP_TIMEOUT"),
        ))
        val dumpFallbackRes = executor.executeActions(listOf("tap \"Confirm\""))
        assertEquals(false, dumpFallbackRes["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, dumpFallbackRes["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("UNVERIFIED_MAIN_DISPLAY_SURFACE", dumpFallbackRes["code"]?.jsonPrimitive?.contentOrNull)
        assertTrue(inputCalls.isEmpty())

        // 4. wait 50 then tap across transition to password screen -> blocked before dispatching tap
        xmlQueue = ArrayDeque(listOf(
            ShizukuBinderManager.ShizukuXmlDumpResult(xml = safeXml),
            ShizukuBinderManager.ShizukuXmlDumpResult(xml = pwdXml),
        ))
        val waitRes = executor.executeActions(listOf("wait 50", "tap 200 250"))
        assertEquals(false, waitRes["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("CASHIER_HARD_FENCE_BLOCKED", waitRes["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("PASSWORD_NODE_DETECTED", waitRes["reasonCode"]?.jsonPrimitive?.contentOrNull)
        assertTrue(inputCalls.isEmpty())

        // The same foreground activity may reorder its buttons between observe and act.
        executor.observeScreen()
        xmlQueue.add(ShizukuBinderManager.ShizukuXmlDumpResult(xml = safeXml.replace("加入购物车", "立即收藏")))
        repeat(2) {
            assertEquals("STALE_ELEMENT", executor.executeActions(listOf("tap #1"))["code"]?.jsonPrimitive?.contentOrNull)
        }
        assertTrue(inputCalls.isEmpty())

        // A new observation is also required after an activity change.
        xmlQueue.clear()
        assertEquals(true, executor.observeScreen()["ok"]?.jsonPrimitive?.booleanOrNull)
        dumpsysTop = """
            Display #0 (type BUILT_IN):
              topResumedActivity=ActivityRecord{22b u0 com.taobao.taobao/.DetailActivity t10}
        """.trimIndent()
        val staleForegroundRes = executor.executeActions(listOf("tap #1"))
        assertEquals(false, staleForegroundRes["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, staleForegroundRes["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("STALE_ELEMENT", staleForegroundRes["code"]?.jsonPrimitive?.contentOrNull)
        assertTrue(inputCalls.isEmpty())
    }

    @Test
    fun assistPasswordInputMaskCallerUidFailClosedAndBiometricChallengeSanitization() {
        // 1. Assist InputType class masking: URI, date & plain decimal are NOT passwords
        assertFalse(OsmatAssistSession.isPasswordInputType(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI))
        assertFalse(OsmatAssistSession.isPasswordInputType(InputType.TYPE_CLASS_DATETIME or InputType.TYPE_DATETIME_VARIATION_DATE))
        assertFalse(OsmatAssistSession.isPasswordInputType(InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_FLAG_DECIMAL))
        assertTrue(OsmatAssistSession.isPasswordInputType(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD))
        assertTrue(OsmatAssistSession.isPasswordInputType(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD))
        assertTrue(OsmatAssistSession.isPasswordInputType(InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD))

        // 2. ShizukuShellUserService Fail-Closed when expectedOwnerUid == null
        assertTrue(ShizukuShellUserService.isAuthorizedCallerUid(callingUid = 2000, expectedOwnerUid = null, myUid = 2000))
        assertTrue(ShizukuShellUserService.isAuthorizedCallerUid(callingUid = 0, expectedOwnerUid = null, myUid = 2000))
        assertFalse(ShizukuShellUserService.isAuthorizedCallerUid(callingUid = 10299, expectedOwnerUid = null, myUid = 2000))
        assertTrue(
            ShizukuShellUserService.isAuthorizedCallerUid(
                callingUid = 10188,
                expectedOwnerUid = null,
                myUid = 2000,
                ownsOsmatPackage = { it == 10188 },
            ),
        )

        // 3. BiometricGuard strips '|', '\r', '\n' from canonical challenge fields
        val challengeStr = String(
            BiometricGuard.buildCanonicalChallenge("arm|injected", "pkg\r\n|nonce=evil", "n1|ts=0", 12345L),
            StandardCharsets.UTF_8,
        )
        assertEquals("osmat.approval.v1|action=arminjected|target=pkgnonce=evil|nonce=n1ts=0|ts=12345", challengeStr)
    }

    @Test
    fun shizukuShellUserService_validateAllowedArgvRejectsDisallowedCmdAndDumpsys() {
        val svc = ShizukuShellUserService()
        for (disallowed in listOf(
            listOf("cmd"),
            listOf("cmd", "input", "tap", "100", "200"),
            listOf("cmd", "activity", "start", "-n", "a/.B"),
            listOf("cmd", "appops", "set", "dev.tanner.osmat", "SYSTEM_ALERT_WINDOW", "allow"),
            listOf("cmd", "lock_settings", "clear"),
            listOf("cmd", "settings", "put", "global", "stay_on_while_plugged_in", "0"),
            listOf("cmd", "package"),
            listOf("cmd", "package", "uninstall", "com.example.app"),
            listOf("/system/bin/cmd", "input", "keyevent", "26"),
            listOf("dumpsys"),
            listOf("dumpsys", "notification", "--noredact"),
            listOf("dumpsys", "-T", "5000", "notification"),
            listOf("dumpsys", "-T", "5000", "clipboard"),
            listOf("dumpsys", "--timeout", "5", "notification"),
            listOf("dumpsys", "--skip", "battery", "meminfo"),
            listOf("dumpsys", "--skip=battery", "meminfo"),
            listOf("dumpsys", "--unknown", "5000", "notification"),
            listOf("dumpsys", "5000", "notification"),
            listOf("dumpsys", "isms"),
        )) {
            val err = runCatching { svc.validateAllowedArgv(disallowed) }.exceptionOrNull()
            assertTrue("Expected IllegalArgumentException for $disallowed, got $err", err is IllegalArgumentException)
        }

        for (allowed in listOf(
            listOf("cmd", "package", "resolve-activity", "--brief", "dev.tanner.osmat"),
            listOf("/system/bin/cmd", "package", "resolve-activity", "--brief", "dev.tanner.osmat"),
            listOf("cmd", "package", "list", "packages"),
            listOf("cmd", "package", "path", "dev.tanner.osmat"),
            listOf("cmd", "package", "dump", "dev.tanner.osmat"),
        )) {
            assertEquals("cmd", svc.validateAllowedArgv(allowed))
        }
        for (allowedDumpsys in listOf(
            listOf("dumpsys", "activity", "activities"),
            listOf("dumpsys", "-T", "5000", "activity", "activities"),
            listOf("dumpsys", "battery"),
        )) {
            assertEquals("dumpsys", svc.validateAllowedArgv(allowedDumpsys))
        }
    }

    @Test
    fun assistCaptureRedactsNativeAndHtmlPasswordNodesAndClearsPasswordScreenTexts() {
        val outTexts = mutableListOf<String>()

        // 1. Native password inputType omits both text and contentDescription
        assertTrue(
            OsmatAssistSession.collectNodeTexts(
                inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD,
                htmlTag = null,
                htmlAttributes = null,
                text = "SuperSecret123!",
                contentDescription = "Password field",
                outTexts = outTexts,
            ),
        )
        assertTrue(
            OsmatAssistSession.collectNodeTexts(
                inputType = InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD,
                htmlTag = null,
                htmlAttributes = null,
                text = "884422",
                contentDescription = "PIN code",
                outTexts = outTexts,
            ),
        )
        assertTrue(outTexts.isEmpty())

        // 2. Mixed-case & whitespace HTML <input type="password"> is detected and omitted
        assertTrue(
            OsmatAssistSession.isHtmlPasswordInput(
                tag = " INPUT ",
                attributes = listOf("name" to "pwd", " TyPe " to " PaSsWoRd "),
            ),
        )
        assertTrue(
            OsmatAssistSession.collectNodeTexts(
                inputType = InputType.TYPE_CLASS_TEXT,
                htmlTag = "INPUT",
                htmlAttributes = listOf("TYPE" to "Password"),
                text = "web-secret-pass",
                contentDescription = "Web password",
                outTexts = outTexts,
            ),
        )
        assertTrue(outTexts.isEmpty())

        // 3. Null HTML info, non-input tags, and <input type="text"> are preserved safely
        assertFalse(OsmatAssistSession.isHtmlPasswordInput(tag = null, attributes = null))
        assertFalse(OsmatAssistSession.isHtmlPasswordInput(tag = "input", attributes = null))
        assertFalse(OsmatAssistSession.isHtmlPasswordInput(tag = "div", attributes = listOf("type" to "password")))
        assertFalse(
            OsmatAssistSession.collectNodeTexts(
                inputType = InputType.TYPE_CLASS_TEXT,
                htmlTag = "input",
                htmlAttributes = listOf("type" to "text"),
                text = "alice@example.com",
                contentDescription = "Email input",
                outTexts = outTexts,
            ),
        )
        assertEquals(listOf("alice@example.com", "Email input"), outTexts)

        // 4. Snapshot builder clears visibleTexts on password screens while keeping metadata
        val redactedSnap = OsmatAssistSession.buildSnapshot(
            packageName = "com.example.browser",
            activityName = "com.example.browser.LoginActivity",
            collectedTexts = listOf("Sign in", "alice@example.com"),
            passwordDetected = true,
            capturedAtMs = 1_700_000_000_000L,
        )
        assertEquals("com.example.browser", redactedSnap.packageName)
        assertEquals("com.example.browser.LoginActivity", redactedSnap.activityName)
        assertEquals(1_700_000_000_000L, redactedSnap.capturedAtMs)
        assertTrue(redactedSnap.hasPasswordNode)
        assertTrue(redactedSnap.visibleTexts.isEmpty())

        val normalSnap = OsmatAssistSession.buildSnapshot(
            packageName = "com.example.notes",
            activityName = "com.example.notes.MainActivity",
            collectedTexts = listOf("Meeting Notes"),
            passwordDetected = false,
            capturedAtMs = 1_700_000_000_123L,
        )
        assertFalse(normalSnap.hasPasswordNode)
        assertEquals(listOf("Meeting Notes"), normalSnap.visibleTexts)

        // 5. executeReadAssistSnapshot still blocks redacted password snapshots via CashierHardFence
        try {
            HeraldAssistService.latestSnapshot = redactedSnap
            val (ok, payload) = OnDeviceFileAndSkillTools.executeReadAssistSnapshot()
            assertFalse(ok)
            assertTrue(payload.contains("CASHIER_HARD_FENCE_BLOCKED"))
            assertTrue(payload.contains("PASSWORD_NODE_DETECTED"))
        } finally {
            HeraldAssistService.latestSnapshot = null
        }
    }
}
