package dev.tanner.osmat.privilege

/**
 * Driver-level financial & cashier hard fence for Osmat Android Edge.
 *
 * Author: Tanner
 *
 * Enforces an unconditional fail-closed input barrier before any automated tap/type
 * actuation reaches Shizuku or VirtualDisplay surfaces. Pre-checkout shopping research
 * actions (e.g. "加入购物车", "领券", "搜索商品", "比价") pass cleanly, whereas payment apps,
 * WeChat wallet/pay activities, password fields, and payment execution controls immediately
 * halt automation and require physical Display 0 handoff to the human owner.
 */
object CashierHardFence {

    data class FenceVerdict(
        val blocked: Boolean,
        val reasonCode: String?,
        val matchedSignal: String?,
        val requiresMainScreenHandoff: Boolean,
    )

    private val EXACT_OR_PREFIX_PAYMENT_PACKAGES = listOf(
        "com.eg.android.alipaygphone",
        "com.unionpay",
        "cn.gov.pbc.dcep",
        "com.pingan.paces.ccms",
        "com.cib.cibmb",
        "com.cgbchina.xpt",
        "com.jd.jrapp",
        "com.paypal.android.p2pmobile",
    )

    private val BANK_PACKAGE_PREFIXES = listOf(
        "com.chinamworld.",
        "com.icbc",
        "com.cmbchina.",
    )

    private val BANK_SEGMENT_REGEX = Regex("(^|\\.)([a-z0-9_]*bank[a-z0-9_]*)(\\.|$)")

    private val WECHAT_PACKAGE = "com.tencent.mm"

    private val WECHAT_FINANCE_ACTIVITY_TOKENS = listOf(
        "wallet",
        "pay",
        "remittance",
        "luckymoney",
        "cashier",
    )

    private val GLOBAL_CASHIER_ACTIVITY_TOKENS = listOf(
        "alipay.sdk",
        "h5payactivity",
        "cashier",
        "wallet",
        "remittance",
        "luckymoney",
        "wxpay",
        "payactivity",
    )

    private val PAYMENT_EXECUTION_PHRASES = listOf(
        "立即支付",
        "立即付款",
        "确认支付",
        "确认付款",
        "确认转账",
        "免密支付",
        "指纹支付",
        "刷脸支付",
        "极速支付",
        "请输入支付密码",
        "输入支付密码",
        "安全键盘",
        "去支付",
        "去付款",
        "一键支付",
        "一键付款",
        "先用后付",
        "塞钱进红包",
        "Pay Now",
        "Confirm Payment",
    )

    private val CURRENCY_PAYMENT_BUTTON_REGEX = Regex(
        "(?<![实待已应未预首尾总])(?:(?:去|确认|立即|一键|免密|极速)?(?:支付|付款))\\s*[¥￥$]",
    )

    private val COMPACT_PAYMENT_PHRASES: List<Pair<String, String>> = PAYMENT_EXECUTION_PHRASES.map { phrase ->
        phrase to stripAllWhitespace(phrase)
    }

    /** Safe pre-checkout shopping actions documented for deterministic regression clarity. */
    val SAFE_PRE_CHECKOUT_PHRASES: Set<String> = setOf(
        "加入购物车",
        "领券",
        "搜索商品",
        "比价",
    )

    fun evaluateScreen(
        packageName: String,
        activityName: String?,
        visibleTexts: List<String>,
        hasPasswordNode: Boolean,
        additionalPackages: Collection<String> = emptyList(),
        additionalActivities: Collection<String> = emptyList(),
    ): FenceVerdict {
        if (hasPasswordNode) {
            return blockedVerdict(
                reasonCode = "PASSWORD_NODE_DETECTED",
                matchedSignal = "password=true",
            )
        }

        val normalizedPkg = packageName.trim().lowercase()
        val normalizedActivity = activityName?.trim()?.lowercase().orEmpty()

        val matchedPaymentPkg = matchFinancialPackage(normalizedPkg)
            ?: additionalPackages.firstNotNullOfOrNull { extra -> matchFinancialPackage(extra.trim().lowercase()) }
        if (matchedPaymentPkg != null) {
            return blockedVerdict(
                reasonCode = "FINANCIAL_PACKAGE_BLOCKED",
                matchedSignal = matchedPaymentPkg,
            )
        }

        val hasWeChat = normalizedPkg == WECHAT_PACKAGE ||
            additionalPackages.any { it.trim().equals(WECHAT_PACKAGE, ignoreCase = true) }
        val normalizedActivities = LinkedHashSet<String>()
        if (normalizedActivity.isNotEmpty()) normalizedActivities.add(normalizedActivity)
        for (extra in additionalActivities) {
            val norm = extra.trim().lowercase()
            if (norm.isNotEmpty()) normalizedActivities.add(norm)
        }
        if (normalizedActivities.isNotEmpty()) {
            for (act in normalizedActivities) {
                val actPkg = act.substringBefore('/', missingDelimiterValue = "")
                val isWeChatActivity = (actPkg.isNotEmpty() && actPkg == WECHAT_PACKAGE) ||
                    (actPkg.isEmpty() && hasWeChat)
                if (isWeChatActivity) {
                    val matchedWeChatToken = WECHAT_FINANCE_ACTIVITY_TOKENS.firstOrNull { token ->
                        act.contains(token)
                    }
                    if (matchedWeChatToken != null) {
                        return blockedVerdict(
                            reasonCode = "WECHAT_PAY_ACTIVITY_BLOCKED",
                            matchedSignal = "$WECHAT_PACKAGE/$matchedWeChatToken",
                        )
                    }
                }
            }
            for (act in normalizedActivities) {
                val matchedCashierToken = GLOBAL_CASHIER_ACTIVITY_TOKENS.firstOrNull { token ->
                    act.contains(token)
                }
                if (matchedCashierToken != null) {
                    val hostLabel = act.substringBefore('/', missingDelimiterValue = "").ifEmpty {
                        normalizedPkg.ifEmpty { "host" }
                    }
                    return blockedVerdict(
                        reasonCode = "PAYMENT_ACTIVITY_BLOCKED",
                        matchedSignal = "$hostLabel/$matchedCashierToken",
                    )
                }
            }
        }

        val cleanedTexts = ArrayList<Pair<String, String>>(visibleTexts.size)
        for (rawText in visibleTexts) {
            val compact = stripAllWhitespace(rawText)
            if (compact.isEmpty() || compact in SAFE_PRE_CHECKOUT_PHRASES) {
                continue
            }
            val matchedPhrase = COMPACT_PAYMENT_PHRASES.firstOrNull { (canonical, compactPhrase) ->
                rawText.contains(canonical, ignoreCase = true) ||
                    compact.contains(compactPhrase, ignoreCase = true)
            }?.first
            if (matchedPhrase != null) {
                return blockedVerdict(
                    reasonCode = "PAYMENT_EXECUTION_TEXT_DETECTED",
                    matchedSignal = matchedPhrase,
                )
            }
            cleanedTexts.add(rawText to compact)
        }

        for ((rawText, compact) in cleanedTexts) {
            val currencyMatch = CURRENCY_PAYMENT_BUTTON_REGEX.find(rawText)
                ?: CURRENCY_PAYMENT_BUTTON_REGEX.find(compact)
            if (currencyMatch != null) {
                return blockedVerdict(
                    reasonCode = "PAYMENT_EXECUTION_TEXT_DETECTED",
                    matchedSignal = currencyMatch.value.trim(),
                )
            }
        }

        return FenceVerdict(
            blocked = false,
            reasonCode = null,
            matchedSignal = null,
            requiresMainScreenHandoff = false,
        )
    }

    internal fun stripAllWhitespace(raw: String): String {
        if (raw.isEmpty()) return ""
        val sb = StringBuilder(raw.length)
        for (ch in raw) {
            val type = Character.getType(ch)
            if (!ch.isWhitespace() && type != Character.FORMAT.toInt() && type != Character.CONTROL.toInt()) {
                sb.append(ch)
            }
        }
        return sb.toString()
    }

    private fun matchFinancialPackage(normalizedPkg: String): String? {
        if (normalizedPkg.isEmpty()) return null
        val len = normalizedPkg.length
        for (target in EXACT_OR_PREFIX_PAYMENT_PACKAGES) {
            if (normalizedPkg == target || (len > target.length && normalizedPkg[target.length] == '.' && normalizedPkg.startsWith(target))) {
                return normalizedPkg
            }
        }
        for (prefix in BANK_PACKAGE_PREFIXES) {
            if (normalizedPkg.startsWith(prefix)) {
                return normalizedPkg
            }
        }
        if ("bank" in normalizedPkg && BANK_SEGMENT_REGEX.containsMatchIn(normalizedPkg)) {
            return normalizedPkg
        }
        return null
    }

    private fun blockedVerdict(reasonCode: String, matchedSignal: String): FenceVerdict =
        FenceVerdict(
            blocked = true,
            reasonCode = reasonCode,
            matchedSignal = matchedSignal,
            requiresMainScreenHandoff = true,
        )
}
