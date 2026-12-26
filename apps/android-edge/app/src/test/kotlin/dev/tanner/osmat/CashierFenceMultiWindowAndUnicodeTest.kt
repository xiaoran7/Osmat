package dev.tanner.osmat

import dev.tanner.osmat.privilege.CashierHardFence
import dev.tanner.osmat.privilege.ShizukuBinderManager
import dev.tanner.osmat.privilege.ShizukuController
import dev.tanner.osmat.privilege.ShizukuDisplayInspector
import dev.tanner.osmat.privilege.ShizukuStepExecutor
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/**
 * Regression tests for Android [CashierHardFence] split-screen multi-activity inspection
 * and Unicode format/control character stripping.
 *
 * Author: Tanner
 */
class CashierFenceMultiWindowAndUnicodeTest {

    private fun generateEcKeyPair(): KeyPair = KeyPairGenerator.getInstance("EC").apply {
        initialize(ECGenParameterSpec("secp256r1"))
    }.generateKeyPair()

    private fun signHex(kp: KeyPair, payload: ByteArray): String =
        Signature.getInstance("SHA256withECDSA").run {
            initSign(kp.private)
            update(payload)
            sign()
        }.joinToString("") { "%02x".format(it) }

    private fun armedController(): ShizukuController {
        val kp = generateEcKeyPair()
        return ShizukuController(
            isKeyguardLockedProvider = { false },
            hardwarePublicKeyProvider = { kp.public },
        ).apply {
            val challenge = issueArmChallenge()
            assertTrue(armWithSignature(signHex(kp, challenge.challengeBytes)))
        }
    }

    private fun fakeBackend(
        controller: ShizukuController,
        activeDisplay: Int? = null,
        dumpsysOutput: String,
        xml: String = """<hierarchy><node text="搜索商品" package="com.taobao.taobao" class="android.widget.Button" clickable="true" enabled="true" bounds="[40,120][300,220]" /></hierarchy>""",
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
            virtualDisplayId = activeDisplay,
            lastError = null,
        )

        override suspend fun dumpUiXml(displayId: Int) =
            ShizukuBinderManager.ShizukuXmlDumpResult(xml = xml)

        override suspend fun captureScreenshotBytes(displayId: Int) = ByteArray(0)

        override suspend fun exec(argv: List<String>, timeoutMs: Long, idempotent: Boolean) =
            if (argv == listOf("dumpsys", "activity", "activities")) {
                ShizukuBinderManager.ShizukuExecResult(exitCode = 0, stdout = dumpsysOutput)
            } else {
                ShizukuBinderManager.ShizukuExecResult(exitCode = 0, stdout = "ok")
            }

        override suspend fun setClipboardText(text: String) = true
        override fun resolveLaunchComponent(query: String) =
            "com.taobao.taobao" to "com.taobao.taobao/.TBMainActivity"
        override fun displaySize(displayId: Int) = 1080 to 2400
        override fun activeDisplayId(): Int? = activeDisplay
    }

    @Test
    fun displayInspector_collectsAllSplitScreenComponentsAndPrioritizesTopResumed() {
        val dumpsys = """
            Display #0 (activities from top to bottom):
              * Task{101 #41 type=standard A=10123:com.taobao.taobao}
                mResumedActivity: ActivityRecord{a1 u0 com.taobao.taobao/.TBMainActivity t41}
              * Task{102 #42 type=standard A=10200:com.eg.android.AlipayGphone}
                ResumedActivity: ActivityRecord{b2 u0 com.eg.android.AlipayGphone/.AlipayLogin t42}
              topResumedActivity=ActivityRecord{b2 u0 com.eg.android.AlipayGphone/.AlipayLogin t42}
              mFocusedApp=ActivityRecord{b2 u0 com.eg.android.AlipayGphone/.AlipayLogin t42}
            Display #2 (activities from top to bottom):
              topResumedActivity=ActivityRecord{c3 u0 com.android.settings/.Settings t55}
        """.trimIndent()

        val display0 = ShizukuDisplayInspector.parseVisibleComponentsForDisplay(dumpsys, 0)
        assertEquals(
            listOf(
                "com.eg.android.AlipayGphone" to "com.eg.android.AlipayGphone/com.eg.android.AlipayGphone.AlipayLogin",
                "com.taobao.taobao" to "com.taobao.taobao/com.taobao.taobao.TBMainActivity",
            ),
            display0,
        )
        assertEquals(display0.first(), ShizukuDisplayInspector.parseTopComponentForDisplay(dumpsys, 0))

        val display2 = ShizukuDisplayInspector.parseVisibleComponentsForDisplay(dumpsys, 2)
        assertEquals(
            listOf("com.android.settings" to "com.android.settings/com.android.settings.Settings"),
            display2,
        )

        assertTrue(ShizukuDisplayInspector.parseVisibleComponentsForDisplay("", 0).isEmpty())
        assertTrue(ShizukuDisplayInspector.parseVisibleComponentsForDisplay(dumpsys, -1).isEmpty())
        assertNull(ShizukuDisplayInspector.parseTopComponentForDisplay(dumpsys, 9))
    }

    @Test
    fun stepExecutor_blocksSplitScreenPaymentAppAndWeChatPayOnDisplay0() = runTest {
        val alipaySplitDump = """
            Display #0 (activities from top to bottom):
              topResumedActivity=ActivityRecord{a1 u0 com.taobao.taobao/.TBMainActivity t41}
              ResumedActivity: ActivityRecord{b2 u0 com.eg.android.AlipayGphone/.AlipayLogin t42}
        """.trimIndent()
        val ctrl1 = armedController()
        val exec1 = ShizukuStepExecutor(
            context = null,
            backend = fakeBackend(ctrl1, dumpsysOutput = alipaySplitDump),
            controller = ctrl1,
            settleDelayMs = 0L,
        )

        val obs1 = exec1.observeScreen()
        assertEquals(false, obs1["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("CASHIER_HARD_FENCE_BLOCKED", obs1["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("FINANCIAL_PACKAGE_BLOCKED", obs1["reasonCode"]?.jsonPrimitive?.contentOrNull)

        val act1 = exec1.executeActions(listOf("tap 100 150"))
        assertEquals(false, act1["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("CASHIER_HARD_FENCE_BLOCKED", act1["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("FINANCIAL_PACKAGE_BLOCKED", act1["reasonCode"]?.jsonPrimitive?.contentOrNull)

        val wechatPaySplitDump = """
            Display #0 (activities from top to bottom):
              topResumedActivity=ActivityRecord{a1 u0 com.taobao.taobao/.TBMainActivity t41}
              ResumedActivity: ActivityRecord{w2 u0 com.tencent.mm/.plugin.wallet_index.ui.WalletBrandUI t43}
        """.trimIndent()
        val ctrl2 = armedController()
        val exec2 = ShizukuStepExecutor(
            context = null,
            backend = fakeBackend(ctrl2, dumpsysOutput = wechatPaySplitDump),
            controller = ctrl2,
            settleDelayMs = 0L,
        )

        val obs2 = exec2.observeScreen()
        assertEquals(false, obs2["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("CASHIER_HARD_FENCE_BLOCKED", obs2["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("WECHAT_PAY_ACTIVITY_BLOCKED", obs2["reasonCode"]?.jsonPrimitive?.contentOrNull)

        val act2 = exec2.executeActions(listOf("tap 100 150"))
        assertEquals(false, act2["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("CASHIER_HARD_FENCE_BLOCKED", act2["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("WECHAT_PAY_ACTIVITY_BLOCKED", act2["reasonCode"]?.jsonPrimitive?.contentOrNull)
    }

    @Test
    fun stepExecutor_blocksSplitScreenPaymentOnVirtualDisplayAndAllowsSafeSplitScreen() = runTest {
        val vdSplitDump = """
            Display #2 (activities from top to bottom):
              topResumedActivity=ActivityRecord{a1 u0 com.taobao.taobao/.TBMainActivity t60}
              ResumedActivity: ActivityRecord{w2 u0 com.tencent.mm/.plugin.luckymoney.ui.LuckyMoneyPrepareUI t61}
        """.trimIndent()
        val ctrlVd = armedController()
        val execVd = ShizukuStepExecutor(
            context = null,
            backend = fakeBackend(ctrlVd, activeDisplay = 2, dumpsysOutput = vdSplitDump),
            controller = ctrlVd,
            settleDelayMs = 0L,
        )

        val obsVd = execVd.observeScreen()
        assertEquals(false, obsVd["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("CASHIER_HARD_FENCE_BLOCKED", obsVd["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("WECHAT_PAY_ACTIVITY_BLOCKED", obsVd["reasonCode"]?.jsonPrimitive?.contentOrNull)

        val actVd = execVd.executeActions(listOf("tap 100 150"))
        assertEquals(false, actVd["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("CASHIER_HARD_FENCE_BLOCKED", actVd["code"]?.jsonPrimitive?.contentOrNull)

        val safeSplitDump = """
            Display #0 (activities from top to bottom):
              topResumedActivity=ActivityRecord{a1 u0 com.taobao.taobao/.TBMainActivity t70}
              ResumedActivity: ActivityRecord{s2 u0 com.android.settings/.Settings t71}
        """.trimIndent()
        val ctrlSafe = armedController()
        val execSafe = ShizukuStepExecutor(
            context = null,
            backend = fakeBackend(ctrlSafe, dumpsysOutput = safeSplitDump),
            controller = ctrlSafe,
            settleDelayMs = 0L,
        )
        val obsSafe = execSafe.observeScreen()
        assertEquals(true, obsSafe["ok"]?.jsonPrimitive?.booleanOrNull)
    }

    @Test
    fun cashierHardFence_checksAdditionalActivitiesAndStripsUnicodeFormatAndControlChars() {
        val embeddedCashier = CashierHardFence.evaluateScreen(
            packageName = "com.taobao.taobao",
            activityName = "com.taobao.taobao/com.taobao.tao.TBMainActivity",
            visibleTexts = listOf("搜索商品"),
            hasPasswordNode = false,
            additionalPackages = listOf("com.taobao.taobao", "com.sankuai.meituan"),
            additionalActivities = listOf("com.sankuai.meituan/com.alipay.sdk.app.H5PayActivity"),
        )
        assertTrue(embeddedCashier.blocked)
        assertEquals("PAYMENT_ACTIVITY_BLOCKED", embeddedCashier.reasonCode)
        assertEquals("com.sankuai.meituan/alipay.sdk", embeddedCashier.matchedSignal)

        val obfuscatedLabels = listOf(
            "确\u00AD认\u00AD支\u00AD付",
            "Pay\u00ADNow",
            "支付\u2060¥29.90",
            "确\u200E认\u202E支付",
            "Confirm\u200F Payment",
            "立即\u0000支付",
            "去\u001F付款",
            "付款\u2060\u00AD￥100",
        )
        for (label in obfuscatedLabels) {
            val verdict = CashierHardFence.evaluateScreen(
                packageName = "com.taobao.taobao",
                activityName = "com.taobao.tao.TBMainActivity",
                visibleTexts = listOf(label),
                hasPasswordNode = false,
            )
            assertTrue("Expected obfuscated label '$label' to be blocked", verdict.blocked)
            assertEquals("PAYMENT_EXECUTION_TEXT_DETECTED", verdict.reasonCode)
            assertTrue(verdict.requiresMainScreenHandoff)
        }

        val safeBrowse = CashierHardFence.evaluateScreen(
            packageName = "com.taobao.taobao",
            activityName = "com.taobao.android.detail.wrapper.activity.DetailActivity",
            visibleTexts = listOf("加入购物车", "领券", "搜索商品", "比价", "待付款 ¥88.00"),
            hasPasswordNode = false,
        )
        assertFalse(safeBrowse.blocked)
        assertNull(safeBrowse.reasonCode)
        assertFalse(safeBrowse.requiresMainScreenHandoff)
    }

    @Test
    fun cashierHardFence_scopesWeChatTokensToWeChatActivitiesOnly() = runTest {
        // Non-WeChat split-screen activity containing "pay" must not be false-positively blocked
        // when WeChat chat is open in the other pane.
        val newsPaywallWithWeChatChat = CashierHardFence.evaluateScreen(
            packageName = "com.example.news",
            activityName = "com.example.news/com.example.news.PaywallActivity",
            visibleTexts = listOf("订阅会员"),
            hasPasswordNode = false,
            additionalPackages = listOf("com.example.news", "com.tencent.mm"),
            additionalActivities = listOf(
                "com.example.news/com.example.news.PaywallActivity",
                "com.tencent.mm/com.tencent.mm.ui.LauncherUI",
            ),
        )
        assertFalse(newsPaywallWithWeChatChat.blocked)
        assertNull(newsPaywallWithWeChatChat.reasonCode)
        assertFalse(newsPaywallWithWeChatChat.requiresMainScreenHandoff)

        // End-to-end ShizukuStepExecutor split-screen check: WeChat chat + non-WeChat PaywallActivity.
        val splitDump = """
            Display #0 (activities from top to bottom):
              topResumedActivity=ActivityRecord{n1 u0 com.example.news/.PaywallActivity t80}
              ResumedActivity: ActivityRecord{w1 u0 com.tencent.mm/.ui.LauncherUI t81}
        """.trimIndent()
        val ctrl = armedController()
        val exec = ShizukuStepExecutor(
            context = null,
            backend = fakeBackend(
                ctrl,
                dumpsysOutput = splitDump,
                xml = """<hierarchy><node text="阅读全文" package="com.example.news" class="android.widget.Button" clickable="true" enabled="true" bounds="[40,120][300,220]" /></hierarchy>""",
            ),
            controller = ctrl,
            settleDelayMs = 0L,
        )
        val obs = exec.observeScreen()
        assertEquals(true, obs["ok"]?.jsonPrimitive?.booleanOrNull)

        // WeChat pay activity passed only in additionalActivities (without com.tencent.mm in packages)
        // must still be blocked.
        val weChatActivityOnly = CashierHardFence.evaluateScreen(
            packageName = "com.taobao.taobao",
            activityName = "com.taobao.taobao/com.taobao.tao.TBMainActivity",
            visibleTexts = listOf("搜索商品"),
            hasPasswordNode = false,
            additionalPackages = emptyList(),
            additionalActivities = listOf("com.tencent.mm/com.tencent.mm.plugin.pay.PayUI"),
        )
        assertTrue(weChatActivityOnly.blocked)
        assertEquals("WECHAT_PAY_ACTIVITY_BLOCKED", weChatActivityOnly.reasonCode)
        assertEquals("com.tencent.mm/pay", weChatActivityOnly.matchedSignal)

        // Bare WeChat activity class name (without package prefix) still matches when packageName is WeChat.
        val bareWeChatActivity = CashierHardFence.evaluateScreen(
            packageName = "com.tencent.mm",
            activityName = ".plugin.pay.PayUI",
            visibleTexts = emptyList(),
            hasPasswordNode = false,
        )
        assertTrue(bareWeChatActivity.blocked)
        assertEquals("WECHAT_PAY_ACTIVITY_BLOCKED", bareWeChatActivity.reasonCode)
        assertEquals("com.tencent.mm/pay", bareWeChatActivity.matchedSignal)
    }
}
