package dev.tanner.osmat.keepalive

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.os.Process
import android.provider.Settings
import java.io.File

/**
 * OEM-aware Background Power, Battery Optimization & Auto-Start Remediation Launcher.
 * - Supports vivo / iQOO (OriginOS), Xiaomi / Redmi (HyperOS / MIUI), OPPO / OnePlus / Realme
 *   (ColorOS / OxygenOS), Huawei / Honor (HarmonyOS / EMUI / MagicOS), plus universal Android fallbacks.
 * - Inspects `PowerManager.isIgnoringBatteryOptimizations` and `/sys/fs/cgroup` `cgroup.events` frozen markers.
 *
 * Author: Tanner
 */
class VivoPowerGuide {

    fun isVivoDevice(
        manufacturer: String? = Build.MANUFACTURER,
        brand: String? = Build.BRAND,
    ): Boolean = Companion.isVivoDevice(manufacturer, brand)

    fun buildVivoPowerIntent(packageName: String): Intent =
        Companion.buildVivoPowerIntent(packageName)

    fun buildAppDetailsFallbackIntent(packageName: String): Intent =
        Companion.buildAppDetailsFallbackIntent(packageName)

    fun isCgroupFrozen(cgroupEventsText: String): Boolean =
        Companion.isCgroupFrozen(cgroupEventsText)

    fun openBackgroundPowerSettings(context: Context): Boolean =
        Companion.openBackgroundPowerSettings(context)

    companion object {
        const val VIVO_POWER_PKG = "com.iqoo.powersaving"
        const val VIVO_POWER_HIGH_BG_ACTIVITY = "com.iqoo.powersaving.PowerSavingManagerActivity"
        const val VIVO_POWER_ACTIVITY = "com.iqoo.powersaving.fuelgauge.PowerUsageSummaryActivity"
        const val VIVO_ABE_PKG = "com.vivo.abe"
        const val VIVO_ABE_EXCESSIVE_POWER_ACTIVITY =
            "com.vivo.applicationbehaviorengine.ui.ExcessivePowerManagerActivity"
        const val VIVO_PERM_PKG = "com.vivo.permissionmanager"
        const val VIVO_PERM_BG_START_ACTIVITY =
            "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"
        const val VIVO_SECURE_PKG = "com.iqoo.secure"
        const val VIVO_SECURE_BG_START_ACTIVITY =
            "com.iqoo.secure.ui.phoneoptimize.BgStartUpManager"
        private val FROZEN_LINE_REGEX = Regex("""^frozen\s+1$""", RegexOption.MULTILINE)

        private fun matchesBrand(
            manufacturer: String?,
            brand: String?,
            vararg needles: String,
        ): Boolean = listOfNotNull(manufacturer, brand).any { raw ->
            needles.any { needle -> raw.equals(needle, ignoreCase = true) || raw.contains(needle, ignoreCase = true) }
        }

        fun isVivoDevice(
            manufacturer: String? = Build.MANUFACTURER,
            brand: String? = Build.BRAND,
        ): Boolean = matchesBrand(manufacturer, brand, "vivo", "iqoo")

        fun isXiaomiDevice(
            manufacturer: String? = Build.MANUFACTURER,
            brand: String? = Build.BRAND,
        ): Boolean = matchesBrand(manufacturer, brand, "xiaomi", "redmi", "poco")

        fun isOppoFamilyDevice(
            manufacturer: String? = Build.MANUFACTURER,
            brand: String? = Build.BRAND,
        ): Boolean = matchesBrand(manufacturer, brand, "oppo", "oneplus", "realme")

        fun isHuaweiFamilyDevice(
            manufacturer: String? = Build.MANUFACTURER,
            brand: String? = Build.BRAND,
        ): Boolean = matchesBrand(manufacturer, brand, "huawei", "honor")

        private fun componentIntent(pkg: String, cls: String, packageName: String? = null): Intent =
            Intent()
                .setClassName(pkg, cls)
                .apply {
                    if (!packageName.isNullOrBlank()) {
                        putExtra("package_name", packageName)
                    }
                }
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

        fun buildVivoPowerIntent(packageName: String): Intent =
            componentIntent(VIVO_POWER_PKG, VIVO_POWER_ACTIVITY, packageName)

        fun buildRequestIgnoreBatteryIntent(packageName: String): Intent =
            Intent(
                Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                Uri.fromParts("package", packageName, null),
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

        fun buildIgnoreBatteryListIntent(): Intent =
            Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

        fun buildAppDetailsFallbackIntent(packageName: String): Intent =
            Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.fromParts("package", packageName, null),
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

        fun buildBackgroundPowerSpecs(
            vivoOrIqoo: Boolean = isVivoDevice(),
            manufacturer: String? = Build.MANUFACTURER,
            brand: String? = Build.BRAND,
        ): List<Pair<String, String>> = when {
            vivoOrIqoo -> listOf(
                VIVO_POWER_PKG to VIVO_POWER_HIGH_BG_ACTIVITY,
                VIVO_ABE_PKG to VIVO_ABE_EXCESSIVE_POWER_ACTIVITY,
                VIVO_POWER_PKG to VIVO_POWER_ACTIVITY,
            )
            isXiaomiDevice(manufacturer, brand) -> listOf(
                "com.miui.powerkeeper" to "com.miui.powerkeeper.ui.HiddenAppsConfigActivity",
            )
            isOppoFamilyDevice(manufacturer, brand) -> listOf(
                "com.oplus.battery" to "com.oplus.powermanager.fuelgaue.PowerUsageModelActivity",
                "com.coloros.oppoguardelf" to "com.coloros.powermanager.fuelgaue.PowerUsageModelActivity",
            )
            isHuaweiFamilyDevice(manufacturer, brand) -> listOf(
                "com.huawei.systemmanager" to "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
                "com.hihonor.systemmanager" to "com.hihonor.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
            )
            else -> emptyList()
        }

        fun buildAutoStartSpecs(
            manufacturer: String? = Build.MANUFACTURER,
            brand: String? = Build.BRAND,
        ): List<Pair<String, String>> = when {
            isVivoDevice(manufacturer, brand) -> listOf(
                VIVO_PERM_PKG to VIVO_PERM_BG_START_ACTIVITY,
                VIVO_SECURE_PKG to VIVO_SECURE_BG_START_ACTIVITY,
                VIVO_PERM_PKG to "com.vivo.permissionmanager.activity.PurviewTabActivity",
            )
            isXiaomiDevice(manufacturer, brand) -> listOf(
                "com.miui.securitycenter" to "com.miui.permcenter.autostart.AutoStartManagementActivity",
            )
            isOppoFamilyDevice(manufacturer, brand) -> listOf(
                "com.coloros.safecenter" to "com.coloros.safecenter.startupapp.StartupAppListActivity",
                "com.oplus.safecenter" to "com.oplus.safecenter.startupapp.StartupAppListActivity",
            )
            isHuaweiFamilyDevice(manufacturer, brand) -> listOf(
                "com.huawei.systemmanager" to "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
                "com.hihonor.systemmanager" to "com.hihonor.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
            )
            else -> emptyList()
        }

        fun buildCandidateIntents(
            packageName: String,
            vivoOrIqoo: Boolean = isVivoDevice(),
            manufacturer: String? = Build.MANUFACTURER,
            brand: String? = Build.BRAND,
        ): List<Intent> = buildList {
            val specs = buildBackgroundPowerSpecs(vivoOrIqoo, manufacturer, brand)
            for ((pkg, cls) in specs) {
                val intent = componentIntent(pkg, cls, packageName)
                if (pkg == "com.miui.powerkeeper") {
                    intent.putExtra("package_label", "Osmat")
                }
                add(intent)
            }
            if (specs.isEmpty()) {
                add(buildIgnoreBatteryListIntent())
            }
            add(buildAppDetailsFallbackIntent(packageName))
        }

        fun buildAutoStartCandidateIntents(
            packageName: String,
            manufacturer: String? = Build.MANUFACTURER,
            brand: String? = Build.BRAND,
        ): List<Intent> = buildList {
            for ((pkg, cls) in buildAutoStartSpecs(manufacturer, brand)) {
                add(componentIntent(pkg, cls, packageName))
            }
            add(buildAppDetailsFallbackIntent(packageName))
        }

        private fun tryStartFirstAvailable(context: Context, intents: List<Intent>): Boolean {
            val pm = context.packageManager
            for (intent in intents) {
                val resolvable = runCatching { pm.resolveActivity(intent, 0) != null }.getOrDefault(true)
                if (!resolvable) continue
                try {
                    context.startActivity(intent)
                    return true
                } catch (_: ActivityNotFoundException) {
                    continue
                } catch (_: SecurityException) {
                    continue
                }
            }
            return false
        }

        fun isIgnoringBatteryOptimizations(context: Context): Boolean = runCatching {
            val pm = context.applicationContext.getSystemService(PowerManager::class.java)
            pm?.isIgnoringBatteryOptimizations(context.packageName) == true
        }.getOrDefault(false)

        fun requestIgnoreBatteryOptimizations(context: Context): Boolean {
            val intents = listOf(
                buildRequestIgnoreBatteryIntent(context.packageName),
                buildIgnoreBatteryListIntent(),
                buildAppDetailsFallbackIntent(context.packageName),
            )
            return tryStartFirstAvailable(context, intents)
        }

        fun openBackgroundPowerSettings(context: Context): Boolean =
            tryStartFirstAvailable(context, buildCandidateIntents(context.packageName))

        fun openAutoStartSettings(context: Context): Boolean =
            tryStartFirstAvailable(context, buildAutoStartCandidateIntents(context.packageName))

        fun isCgroupFrozen(cgroupEventsText: String): Boolean =
            FROZEN_LINE_REGEX.containsMatchIn(cgroupEventsText.replace("\r\n", "\n"))

        fun inspectCurrentCgroupFrozen(
            pid: Int = Process.myPid(),
            uid: Int = Process.myUid(),
            cgroupRoot: File = File("/sys/fs/cgroup"),
        ): Boolean {
            val candidates = ArrayList<File>(4)
            runCatching {
                val procCgroup = File("/proc/$pid/cgroup")
                if (procCgroup.isFile && procCgroup.canRead()) {
                    for (line in procCgroup.readLines()) {
                        val relPath = line.substringAfterLast(':', "").trimStart('/')
                        if (relPath.isNotEmpty()) {
                            candidates.add(File(cgroupRoot, "$relPath/cgroup.events"))
                        }
                    }
                }
            }
            candidates.add(File(cgroupRoot, "uid_$uid/pid_$pid/cgroup.events"))
            candidates.add(File(cgroupRoot, "cgroup.events"))

            for (eventsFile in candidates) {
                val frozen = runCatching {
                    if (eventsFile.isFile && eventsFile.canRead()) {
                        isCgroupFrozen(eventsFile.readText())
                    } else {
                        false
                    }
                }.getOrDefault(false)
                if (frozen) return true
            }
            return false
        }
    }
}
