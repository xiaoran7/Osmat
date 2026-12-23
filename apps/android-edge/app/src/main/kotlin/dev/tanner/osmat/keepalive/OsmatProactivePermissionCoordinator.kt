package dev.tanner.osmat.keepalive

import android.Manifest
import android.app.Activity
import android.app.Dialog
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.Window
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.result.ActivityResultLauncher
import androidx.core.app.ActivityCompat

internal enum class OsmatProactivePermissionStep {
    NONE,
    REQUEST_RUNTIME_PERMISSION,
    WAIT_COMPAT_THEN_SHEET_NOTIFICATIONS,
    SHEET_ENABLE_NOTIFICATIONS,
    REQUEST_BATTERY_EXEMPTION,
    SHEET_ENABLE_CHANNEL_HEADS_UP,
    SHEET_CONFIRM_OEM_FLOAT,
}

private val OSMAT_OEM_MANUAL_FLOAT_BRANDS = listOf(
    "vivo",
    "iqoo",
    "xiaomi",
    "redmi",
    "poco",
    "oppo",
    "oneplus",
    "realme",
    "huawei",
    "honor",
)

internal fun isOsmatOemManualFloatRom(
    manufacturer: String? = Build.MANUFACTURER,
    brand: String? = Build.BRAND,
): Boolean {
    val tags = listOfNotNull(manufacturer, brand)
    return tags.any { raw ->
        OSMAT_OEM_MANUAL_FLOAT_BRANDS.any { needle -> raw.contains(needle, ignoreCase = true) }
    }
}

internal fun resolveOsmatProactivePermissionStep(
    sdkInt: Int,
    targetSdkVersion: Int,
    alertsEnabled: Boolean,
    hasPermission: Boolean,
    channelHeadsUpReady: Boolean,
    batteryOptimizationIgnored: Boolean,
    permanentlyDenied: Boolean,
    shouldShowRationale: Boolean,
    alreadyRequestedRuntimeThisLaunch: Boolean,
    alreadyCheckedCompatThisLaunch: Boolean,
    alreadyRequestedBatteryThisLaunch: Boolean,
    autoBatteryPromptedBefore: Boolean,
    isOemManualFloatRom: Boolean,
    oemFloatConfirmedV3: Boolean,
    snoozedNotifThisLaunch: Boolean,
    snoozedHeadsUpThisLaunch: Boolean,
): OsmatProactivePermissionStep {
    if (!alertsEnabled) return OsmatProactivePermissionStep.NONE
    if (!hasPermission) {
        if (sdkInt >= 33 &&
            targetSdkVersion >= 33 &&
            (!permanentlyDenied || shouldShowRationale) &&
            !alreadyRequestedRuntimeThisLaunch
        ) {
            return OsmatProactivePermissionStep.REQUEST_RUNTIME_PERMISSION
        }
        if (snoozedNotifThisLaunch) return OsmatProactivePermissionStep.NONE
        if (sdkInt >= 33 && targetSdkVersion < 33 && !alreadyCheckedCompatThisLaunch) {
            return OsmatProactivePermissionStep.WAIT_COMPAT_THEN_SHEET_NOTIFICATIONS
        }
        return OsmatProactivePermissionStep.SHEET_ENABLE_NOTIFICATIONS
    }
    if (!batteryOptimizationIgnored && !alreadyRequestedBatteryThisLaunch && !autoBatteryPromptedBefore) {
        return OsmatProactivePermissionStep.REQUEST_BATTERY_EXEMPTION
    }
    if (!channelHeadsUpReady) {
        return if (snoozedHeadsUpThisLaunch) {
            OsmatProactivePermissionStep.NONE
        } else {
            OsmatProactivePermissionStep.SHEET_ENABLE_CHANNEL_HEADS_UP
        }
    }
    if (isOemManualFloatRom && !oemFloatConfirmedV3) {
        return if (snoozedHeadsUpThisLaunch) {
            OsmatProactivePermissionStep.NONE
        } else {
            OsmatProactivePermissionStep.SHEET_CONFIRM_OEM_FLOAT
        }
    }
    return OsmatProactivePermissionStep.NONE
}

/**
 * Proactive startup/resume permission & floating-banner coordinator for Osmat Android Edge.
 * Renders a bottom-anchored rounded sheet (no Emoji, 46dp buttons, dark/light aware) and
 * chains notification permission -> 1-tap battery exemption -> heads-up/OriginOS float setup.
 *
 * Author: Tanner
 */
internal object OsmatProactivePermissionCoordinator {
    private var checkedCompatThisLaunch = false
    private var requestedBatteryThisLaunch = false
    private var snoozedNotifThisLaunch = false
    private var snoozedHeadsUpThisLaunch = false
    private var activeDialog: Dialog? = null
    private var activeStep: OsmatProactivePermissionStep = OsmatProactivePermissionStep.NONE

    fun onActivityResumed(
        activity: Activity,
        launcher: ActivityResultLauncher<String>,
        alreadyRequestedRuntimeThisLaunch: Boolean,
        onMarkRequestedRuntimeThisLaunch: () -> Unit,
    ) {
        if (activity.isFinishing || activity.isDestroyed) return
        val hasPerm = OsmatNotificationHelper.isNotificationPermissionGranted(activity)
        if (hasPerm) {
            OsmatNotificationHelper.onPermissionGrantedInSettings(activity)
        }
        val canShowRationale =
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                ActivityCompat.shouldShowRequestPermissionRationale(
                    activity,
                    Manifest.permission.POST_NOTIFICATIONS,
                )
        val step = resolveOsmatProactivePermissionStep(
            sdkInt = Build.VERSION.SDK_INT,
            targetSdkVersion = activity.applicationInfo.targetSdkVersion,
            alertsEnabled = OsmatNotificationHelper.isAlertsEnabled(activity),
            hasPermission = hasPerm,
            channelHeadsUpReady = hasPerm && OsmatNotificationHelper.isAlertChannelHeadsUpReady(activity),
            batteryOptimizationIgnored = VivoPowerGuide.isIgnoringBatteryOptimizations(activity),
            permanentlyDenied = OsmatNotificationHelper.isPermanentlyDenied(activity),
            shouldShowRationale = canShowRationale,
            alreadyRequestedRuntimeThisLaunch = alreadyRequestedRuntimeThisLaunch,
            alreadyCheckedCompatThisLaunch = checkedCompatThisLaunch,
            alreadyRequestedBatteryThisLaunch = requestedBatteryThisLaunch,
            autoBatteryPromptedBefore = OsmatNotificationHelper.hasAutoPromptedBattery(activity),
            isOemManualFloatRom = isOsmatOemManualFloatRom(),
            oemFloatConfirmedV3 = OsmatNotificationHelper.isOemFloatConfirmedV3(activity),
            snoozedNotifThisLaunch = snoozedNotifThisLaunch,
            snoozedHeadsUpThisLaunch = snoozedHeadsUpThisLaunch,
        )
        when (step) {
            OsmatProactivePermissionStep.NONE -> dismissDialog()
            OsmatProactivePermissionStep.REQUEST_RUNTIME_PERMISSION -> {
                dismissDialog()
                onMarkRequestedRuntimeThisLaunch()
                OsmatNotificationHelper.prepareRuntimePermissionLaunch(activity, userInitiated = false)
                runCatching { launcher.launch(Manifest.permission.POST_NOTIFICATIONS) }
            }
            OsmatProactivePermissionStep.WAIT_COMPAT_THEN_SHEET_NOTIFICATIONS -> {
                checkedCompatThisLaunch = true
                OsmatNotificationHelper.ensureAlertChannel(activity)
                activity.window?.decorView?.postDelayed(
                    {
                        if (activity.isFinishing || activity.isDestroyed) return@postDelayed
                        if (OsmatNotificationHelper.isNotificationPermissionGranted(activity)) return@postDelayed
                        if (!activity.hasWindowFocus()) return@postDelayed
                        showBottomSheet(activity, OsmatProactivePermissionStep.SHEET_ENABLE_NOTIFICATIONS)
                    },
                    520L,
                )
            }
            OsmatProactivePermissionStep.REQUEST_BATTERY_EXEMPTION -> {
                dismissDialog()
                requestedBatteryThisLaunch = true
                OsmatNotificationHelper.markAutoPromptedBattery(activity)
                VivoPowerGuide.requestIgnoreBatteryOptimizations(activity)
            }
            OsmatProactivePermissionStep.SHEET_ENABLE_NOTIFICATIONS,
            OsmatProactivePermissionStep.SHEET_ENABLE_CHANNEL_HEADS_UP,
            OsmatProactivePermissionStep.SHEET_CONFIRM_OEM_FLOAT,
            -> {
                showBottomSheet(activity, step)
            }
        }
    }

    fun onActivityDestroyed() {
        dismissDialog()
    }

    private fun dismissDialog() {
        runCatching { activeDialog?.dismiss() }
        activeDialog = null
        activeStep = OsmatProactivePermissionStep.NONE
    }

    private fun showBottomSheet(activity: Activity, step: OsmatProactivePermissionStep) {
        if (activity.isFinishing || activity.isDestroyed) return
        if (activeDialog?.isShowing == true && activeStep == step) return
        dismissDialog()

        val night = (activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES
        val bgColor = if (night) 0xFF171C19.toInt() else 0xFFFFFFFF.toInt()
        val titleColor = if (night) 0xFFF2F6F3.toInt() else 0xFF14211A.toInt()
        val bodyColor = if (night) 0xFFB4C0B9.toInt() else 0xFF47574F.toInt()
        val handleColor = if (night) 0xFF3E4A43.toInt() else 0xFFD0DBD4.toInt()
        val primaryBg = 0xFF1E7E57.toInt()
        val secondaryBorder = if (night) 0xFF334039.toInt() else 0xFFD3DDD7.toInt()
        val chipBg = if (night) 0xFF202824.toInt() else 0xFFF2F6F4.toInt()
        val density = activity.resources.displayMetrics.density
        fun dp(v: Int): Int = (v * density).toInt()

        val title = when (step) {
            OsmatProactivePermissionStep.SHEET_ENABLE_NOTIFICATIONS -> "开启消息与弹窗通知"
            OsmatProactivePermissionStep.SHEET_ENABLE_CHANNEL_HEADS_UP -> "开启顶部横幅弹窗与铃声"
            else -> "开启顶部悬浮通知权限"
        }
        val body = when (step) {
            OsmatProactivePermissionStep.SHEET_ENABLE_NOTIFICATIONS ->
                "当前系统未开启 Osmat 通知权限，回复完成与审批提醒将无法弹窗和响铃。点击下方按钮直达系统通知页，开启「允许通知」与「悬浮通知」。"
            OsmatProactivePermissionStep.SHEET_ENABLE_CHANNEL_HEADS_UP ->
                "系统当前将消息通知设为静默或无铃声，不会在顶部弹出横幅。点击下方按钮直达通知渠道，开启「悬浮通知」与提示音。"
            else ->
                "当前手机系统默认可能关闭侧载应用的「悬浮通知」。请前往系统通知页确认打开「悬浮通知」，确保收到回复与审批时顶部弹窗并响铃。"
        }
        val primaryLabel = when (step) {
            OsmatProactivePermissionStep.SHEET_ENABLE_NOTIFICATIONS -> "去开启通知权限"
            OsmatProactivePermissionStep.SHEET_ENABLE_CHANNEL_HEADS_UP -> "去开启弹窗与铃声"
            else -> "去开启悬浮通知"
        }
        val secondaryLabel = when (step) {
            OsmatProactivePermissionStep.SHEET_CONFIRM_OEM_FLOAT -> "我已开启，不再提示"
            else -> "稍后"
        }

        val dialog = Dialog(activity)
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE)
        dialog.setCanceledOnTouchOutside(true)

        val root = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(12), dp(20), dp(24))
            background = GradientDrawable().apply {
                setColor(bgColor)
                cornerRadii = floatArrayOf(
                    dp(24).toFloat(), dp(24).toFloat(),
                    dp(24).toFloat(), dp(24).toFloat(),
                    0f, 0f, 0f, 0f,
                )
            }
        }

        val handle = View(activity).apply {
            background = GradientDrawable().apply {
                setColor(handleColor)
                cornerRadius = dp(4).toFloat()
            }
        }
        root.addView(
            handle,
            LinearLayout.LayoutParams(dp(38), dp(4)).apply {
                gravity = Gravity.CENTER_HORIZONTAL
                bottomMargin = dp(16)
            },
        )

        root.addView(
            TextView(activity).apply {
                text = title
                setTextColor(titleColor)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
                setTypeface(null, Typeface.BOLD)
            },
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                bottomMargin = dp(10)
            },
        )

        root.addView(
            TextView(activity).apply {
                text = body
                setTextColor(bodyColor)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
                setLineSpacing(dp(4).toFloat(), 1f)
            },
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                bottomMargin = dp(16)
            },
        )

        val batteryIgnored = VivoPowerGuide.isIgnoringBatteryOptimizations(activity)
        if (!batteryIgnored && step != OsmatProactivePermissionStep.SHEET_ENABLE_NOTIFICATIONS) {
            val batteryRow = TextView(activity).apply {
                text = "同时放行后台省电限制（忽略电池优化）"
                setTextColor(titleColor)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
                gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(14), dp(12), dp(14), dp(12))
                background = GradientDrawable().apply {
                    setColor(chipBg)
                    setStroke(dp(1), secondaryBorder)
                    cornerRadius = dp(12).toFloat()
                }
                setOnClickListener {
                    requestedBatteryThisLaunch = true
                    OsmatNotificationHelper.markAutoPromptedBattery(activity)
                    VivoPowerGuide.requestIgnoreBatteryOptimizations(activity)
                }
            }
            root.addView(
                batteryRow,
                LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                    bottomMargin = dp(12)
                },
            )
        }

        val primaryBtn = TextView(activity).apply {
            text = primaryLabel
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f)
            setTypeface(null, Typeface.BOLD)
            gravity = Gravity.CENTER
            background = GradientDrawable().apply {
                setColor(primaryBg)
                cornerRadius = dp(12).toFloat()
            }
            setOnClickListener {
                dismissDialog()
                when (step) {
                    OsmatProactivePermissionStep.SHEET_ENABLE_NOTIFICATIONS -> {
                        OsmatNotificationHelper.openAppNotificationSettings(activity)
                    }
                    OsmatProactivePermissionStep.SHEET_ENABLE_CHANNEL_HEADS_UP -> {
                        OsmatNotificationHelper.openAlertChannelSettings(activity)
                    }
                    OsmatProactivePermissionStep.SHEET_CONFIRM_OEM_FLOAT -> {
                        OsmatNotificationHelper.setOemFloatConfirmedV3(activity, true)
                        OsmatNotificationHelper.openAppNotificationSettings(activity)
                    }
                    else -> Unit
                }
            }
        }
        root.addView(
            primaryBtn,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(48)).apply {
                bottomMargin = dp(10)
            },
        )

        val secondaryBtn = TextView(activity).apply {
            text = secondaryLabel
            setTextColor(bodyColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
            gravity = Gravity.CENTER
            background = GradientDrawable().apply {
                setColor(Color.TRANSPARENT)
                setStroke(dp(1), secondaryBorder)
                cornerRadius = dp(12).toFloat()
            }
            setOnClickListener {
                if (step == OsmatProactivePermissionStep.SHEET_CONFIRM_OEM_FLOAT) {
                    OsmatNotificationHelper.setOemFloatConfirmedV3(activity, true)
                } else {
                    snoozeStep(step)
                }
                dismissDialog()
            }
        }
        root.addView(
            secondaryBtn,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(44)),
        )

        dialog.setOnCancelListener {
            snoozeStep(step)
            activeDialog = null
            activeStep = OsmatProactivePermissionStep.NONE
        }
        dialog.setContentView(root)
        dialog.window?.apply {
            setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
            setGravity(Gravity.BOTTOM)
            setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        }
        runCatching {
            dialog.show()
            activeDialog = dialog
            activeStep = step
        }
    }

    private fun snoozeStep(step: OsmatProactivePermissionStep) {
        when (step) {
            OsmatProactivePermissionStep.SHEET_ENABLE_NOTIFICATIONS -> snoozedNotifThisLaunch = true
            OsmatProactivePermissionStep.SHEET_ENABLE_CHANNEL_HEADS_UP,
            OsmatProactivePermissionStep.SHEET_CONFIRM_OEM_FLOAT,
            -> snoozedHeadsUpThisLaunch = true
            else -> Unit
        }
    }
}
