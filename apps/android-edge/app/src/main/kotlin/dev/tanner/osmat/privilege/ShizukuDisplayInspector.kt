package dev.tanner.osmat.privilege

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.display.DisplayManager
import android.os.Build
import android.util.DisplayMetrics
import android.view.Display
import android.view.WindowManager
import java.util.Locale

/**
 * Pure-Kotlin `dumpsys activity activities` display parser and Android Binder [ShizukuStepExecutor.StepBackend].
 *
 * Author: Tanner
 */
internal object ShizukuDisplayInspector {

    private val DISPLAY_HEADER_REGEX = Regex("""^\s*Display\s+#(\d+)\b""")
    private val COMPONENT_TOKEN_REGEX = Regex("""([A-Za-z0-9_.$]+/[A-Za-z0-9_.$]+)""")
    private const val TOP_RESUMED_MARKER = "topResumedActivity="
    private val RESUMED_LINE_MARKERS = listOf(
        TOP_RESUMED_MARKER,
        "ResumedActivity:",
        "mResumedActivity:",
        "mFocusedApp=",
    )
    private val SUPERVISOR_BOUNDARY_PREFIXES = listOf(
        "KeyguardController:",
        "LockTaskController:",
        "ActivityTaskSupervisor",
        "mGlobalConfiguration",
        "mTopFocusedDisplayId=",
        "FocusedDisplay",
    )

    internal const val NOTE_VD_TOP_UNKNOWN = "virtual_display_top_unknown"
    internal const val NOTE_UI_DUMP_ERROR_PREFIX = "ui_dump_error:"
    internal const val NOTE_ACTIVITY_DUMP_UNVERIFIED_PREFIX = "activity_dump_unverified:"

    internal data class DisplayComponentQueryResult(
        val components: List<Pair<String, String>>,
        val unverifiedReason: String? = null,
    ) {
        val verified: Boolean get() = unverifiedReason == null && components.isNotEmpty()
        val topComponent: Pair<String, String>? get() = components.firstOrNull()
        val packages: Set<String> get() = components.mapTo(LinkedHashSet()) { it.first }
        val activities: Set<String> get() = components.mapTo(LinkedHashSet()) { it.second }
    }

    private fun leadingIndent(line: String): Int {
        var idx = 0
        while (idx < line.length && line[idx].isWhitespace()) idx++
        return idx
    }

    private fun isSupervisorBoundaryHeader(trimmedLine: String): Boolean =
        SUPERVISOR_BOUNDARY_PREFIXES.any { prefix -> trimmedLine.startsWith(prefix) }

    fun isActivityDumpRelevantLine(line: String): Boolean {
        if (line.isBlank()) return false
        val indent = leadingIndent(line)
        if (indent == 0) return true
        if (DISPLAY_HEADER_REGEX.containsMatchIn(line)) return true
        if (isSupervisorBoundaryHeader(line.substring(indent))) return true
        return RESUMED_LINE_MARKERS.any { marker -> line.contains(marker) }
    }

    fun parseVisibleComponentsForDisplay(dumpsysOutput: String, targetDisplayId: Int): List<Pair<String, String>> {
        if (dumpsysOutput.isBlank() || targetDisplayId < 0) return emptyList()
        var currentDisplayId: Int? = null
        var currentDisplayIndent: Int? = null
        val topResumed = LinkedHashSet<Pair<String, String>>()
        val otherResumed = LinkedHashSet<Pair<String, String>>()

        for (rawLine in dumpsysOutput.lineSequence()) {
            if (rawLine.isBlank()) continue
            val headerMatch = DISPLAY_HEADER_REGEX.find(rawLine)
            if (headerMatch != null) {
                val parsedId = headerMatch.groupValues[1].toIntOrNull()
                currentDisplayId = parsedId
                currentDisplayIndent = if (parsedId != null) leadingIndent(rawLine) else null
                continue
            }
            val activeDisplayId = currentDisplayId ?: continue
            val indent = leadingIndent(rawLine)
            val activeIndent = currentDisplayIndent ?: 0
            if (indent <= activeIndent || isSupervisorBoundaryHeader(rawLine.substring(indent))) {
                currentDisplayId = null
                currentDisplayIndent = null
                continue
            }
            if (activeDisplayId != targetDisplayId) continue

            if (RESUMED_LINE_MARKERS.any { marker -> rawLine.contains(marker) }) {
                val compMatch = COMPONENT_TOKEN_REGEX.find(rawLine) ?: continue
                val rawComponent = compMatch.groupValues[1]
                val pkg = rawComponent.substringBefore('/')
                val cls = rawComponent.substringAfter('/')
                if (pkg.isNotBlank() && cls.isNotBlank()) {
                    val normalizedCls = if (cls.startsWith('.')) "$pkg$cls" else cls
                    val entry = pkg to "$pkg/$normalizedCls"
                    if (rawLine.contains(TOP_RESUMED_MARKER)) {
                        topResumed.add(entry)
                    } else {
                        otherResumed.add(entry)
                    }
                }
            }
        }
        if (topResumed.isEmpty()) return otherResumed.toList()
        val combined = LinkedHashSet<Pair<String, String>>(topResumed.size + otherResumed.size)
        combined.addAll(topResumed)
        combined.addAll(otherResumed)
        return combined.toList()
    }

    internal const val DEFAULT_MAIN_DISPLAY_WIDTH = 1080
    internal const val DEFAULT_MAIN_DISPLAY_HEIGHT = 2400

    fun resolvePhysicalDisplaySize(
        sdkInt: Int,
        maximumWindowBounds: () -> Pair<Int, Int>?,
        realDisplayMetrics: () -> Pair<Int, Int>?,
        fallbackDisplayMetrics: () -> Pair<Int, Int>?,
    ): Pair<Int, Int> {
        if (sdkInt >= Build.VERSION_CODES.R) {
            validSize(runCatching(maximumWindowBounds).getOrNull())?.let { return it }
        }
        validSize(runCatching(realDisplayMetrics).getOrNull())?.let { return it }
        validSize(runCatching(fallbackDisplayMetrics).getOrNull())?.let { return it }
        return DEFAULT_MAIN_DISPLAY_WIDTH to DEFAULT_MAIN_DISPLAY_HEIGHT
    }

    private fun validSize(size: Pair<Int, Int>?): Pair<Int, Int>? =
        size?.takeIf { (w, h) -> w > 0 && h > 0 }

    fun parseTopComponentForDisplay(dumpsysOutput: String, targetDisplayId: Int): Pair<String, String>? =
        parseVisibleComponentsForDisplay(dumpsysOutput, targetDisplayId).firstOrNull()

    fun inspectExecResultForDisplay(
        res: ShizukuBinderManager.ShizukuExecResult,
        displayId: Int,
    ): DisplayComponentQueryResult {
        if (!res.ok) {
            val reason = res.binderError ?: if (res.timedOut) "timeout" else "exit_${res.exitCode}"
            return DisplayComponentQueryResult(emptyList(), "dumpsys_failed:$reason")
        }
        val components = if (res.stdout.isBlank()) {
            emptyList()
        } else {
            parseVisibleComponentsForDisplay(res.stdout, displayId)
        }
        if (res.stdoutTruncated) {
            return DisplayComponentQueryResult(components, "dumpsys_truncated")
        }
        if (res.stdout.isBlank()) {
            return DisplayComponentQueryResult(emptyList(), "dumpsys_empty")
        }
        if (components.isEmpty()) {
            return DisplayComponentQueryResult(emptyList(), "no_visible_components")
        }
        return DisplayComponentQueryResult(components)
    }

    fun buildVirtualDisplayScreen(
        query: DisplayComponentQueryResult,
        displayId: Int,
        modeLabel: String,
        width: Int,
        height: Int,
        fallbackPackage: String,
        fallbackActivity: String,
    ): ShizukuUiTreeParser.ParsedUiScreen {
        val topComp = query.topComponent
        return ShizukuUiTreeParser.ParsedUiScreen(
            packageName = topComp?.first ?: fallbackPackage,
            activity = topComp?.second ?: fallbackActivity,
            width = width,
            height = height,
            displayId = displayId,
            mode = modeLabel,
            elements = emptyList(),
            totalElements = 0,
            uiTreeNote = if (query.verified) "virtual_display_visual_only" else NOTE_VD_TOP_UNKNOWN,
            allRawPackages = query.packages,
            allRawActivities = query.activities,
        )
    }

    fun buildMainDisplayScreen(
        query: DisplayComponentQueryResult,
        dump: ShizukuBinderManager.ShizukuXmlDumpResult,
        modeLabel: String,
        width: Int,
        height: Int,
    ): ShizukuUiTreeParser.ParsedUiScreen {
        val topComp = query.topComponent
        if (!dump.ok) {
            return ShizukuUiTreeParser.ParsedUiScreen(
                packageName = topComp?.first.orEmpty(),
                activity = topComp?.second.orEmpty(),
                width = width,
                height = height,
                displayId = 0,
                mode = modeLabel,
                elements = emptyList(),
                totalElements = 0,
                uiTreeNote = "$NOTE_UI_DUMP_ERROR_PREFIX${dump.error ?: "unknown"}",
                allRawPackages = query.packages,
                allRawActivities = query.activities,
            )
        }
        val parsed = ShizukuUiTreeParser.parse(
            xml = dump.xml,
            width = width,
            height = height,
            displayId = 0,
            mode = modeLabel,
            fallbackPackage = topComp?.first.orEmpty(),
            fallbackActivity = topComp?.second.orEmpty(),
        )
        val unverifiedNote = if (!query.verified) {
            "$NOTE_ACTIVITY_DUMP_UNVERIFIED_PREFIX${query.unverifiedReason ?: "unknown"}"
        } else {
            parsed.uiTreeNote
        }
        return parsed.copy(
            activity = topComp?.second ?: parsed.activity,
            uiTreeNote = unverifiedNote,
            allRawPackages = parsed.allRawPackages + query.packages,
            allRawActivities = parsed.allRawActivities + query.activities,
        )
    }

    fun isUnverifiedMainDisplaySurface(displayId: Int, uiTreeNote: String?): Boolean =
        displayId == 0 && (
            uiTreeNote?.startsWith(NOTE_UI_DUMP_ERROR_PREFIX) == true ||
                uiTreeNote?.startsWith(NOTE_ACTIVITY_DUMP_UNVERIFIED_PREFIX) == true
            )

    fun unverifiedMainDisplayDetail(uiTreeNote: String?, contextLabel: String): String =
        if (uiTreeNote?.startsWith(NOTE_ACTIVITY_DUMP_UNVERIFIED_PREFIX) == true) {
            "Main display activity inspection failed $contextLabel ($uiTreeNote); refusing unverified surface."
        } else {
            "Main display UI tree dump failed $contextLabel ($uiTreeNote); refusing unverified surface."
        }
}

internal class BinderStepBackend(
    private val context: Context,
    private val manager: ShizukuBinderManager,
) : ShizukuStepExecutor.StepBackend {
    override fun refreshStatus() = manager.refreshState()
    override suspend fun dumpUiXml(displayId: Int) = manager.dumpCompactUiXml(displayId)
    override suspend fun captureScreenshotBytes(displayId: Int) = manager.screencap(displayId)
    override suspend fun exec(argv: List<String>, timeoutMs: Long, idempotent: Boolean) =
        manager.execAllowlisted(argv, timeoutMs, idempotent)
    override suspend fun setClipboardText(text: String) = manager.setClipboardText(text)
    override fun attachStepJob(job: kotlinx.coroutines.Job?) = manager.attachActiveStepJob(job)

    override fun displaySize(displayId: Int): Pair<Int, Int> {
        if (displayId > 0) return ShizukuController.DEFAULT_VD_WIDTH to ShizukuController.DEFAULT_VD_HEIGHT
        val dm = runCatching { context.getSystemService(DisplayManager::class.java) }.getOrNull()
        val disp = runCatching { dm?.getDisplay(Display.DEFAULT_DISPLAY) }.getOrNull()
        val displayContext = disp?.let { runCatching { context.createDisplayContext(it) }.getOrNull() } ?: context
        return ShizukuDisplayInspector.resolvePhysicalDisplaySize(
            sdkInt = Build.VERSION.SDK_INT,
            maximumWindowBounds = {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    val wm = displayContext.getSystemService(WindowManager::class.java)
                        ?: context.getSystemService(WindowManager::class.java)
                    wm?.maximumWindowMetrics?.bounds?.let { it.width() to it.height() }
                } else {
                    null
                }
            },
            realDisplayMetrics = {
                disp?.let { display ->
                    val metrics = DisplayMetrics()
                    @Suppress("DEPRECATION")
                    display.getRealMetrics(metrics)
                    metrics.widthPixels to metrics.heightPixels
                }
            },
            fallbackDisplayMetrics = {
                val metrics = displayContext.resources?.displayMetrics ?: context.resources?.displayMetrics
                metrics?.let { it.widthPixels to it.heightPixels }
            },
        )
    }

    override fun resolveLaunchComponent(query: String): Pair<String, String>? {
        val trimmed = query.trim()
        if (trimmed.isEmpty()) return null
        if ('/' in trimmed && ShizukuStepExecutor.COMPONENT_REGEX.matches(trimmed)) {
            val pkg = trimmed.substringBefore('/')
            return pkg to trimmed
        }
        val aliasPkg = ShizukuStepExecutor.COMMON_ALIASES[trimmed.lowercase(Locale.ROOT)] ?: trimmed
        val pm = context.packageManager
        runCatching {
            pm.getLaunchIntentForPackage(aliasPkg)?.component?.let { comp ->
                return comp.packageName to "${comp.packageName}/${comp.className}"
            }
        }
        val launcherIntent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val infos = runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.queryIntentActivities(launcherIntent, PackageManager.ResolveInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION")
                pm.queryIntentActivities(launcherIntent, 0)
            }
        }.getOrDefault(emptyList())
        val matched = infos.firstOrNull { info ->
            val label = runCatching { info.loadLabel(pm).toString().trim() }.getOrDefault("")
            val pkg = info.activityInfo?.packageName.orEmpty()
            label.equals(trimmed, ignoreCase = true) ||
                pkg.equals(aliasPkg, ignoreCase = true) ||
                label.contains(trimmed, ignoreCase = true)
        } ?: return null
        val pkg = matched.activityInfo?.packageName ?: return null
        val cls = matched.activityInfo?.name ?: return null
        return pkg to "$pkg/$cls"
    }
}
