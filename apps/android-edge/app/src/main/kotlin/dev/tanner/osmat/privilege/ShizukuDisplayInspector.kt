package dev.tanner.osmat.privilege

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.display.DisplayManager
import android.os.Build
import android.view.Display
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

    fun parseVisibleComponentsForDisplay(dumpsysOutput: String, targetDisplayId: Int): List<Pair<String, String>> {
        if (dumpsysOutput.isBlank() || targetDisplayId < 0) return emptyList()
        var currentDisplayId: Int? = null
        val topResumed = LinkedHashSet<Pair<String, String>>()
        val otherResumed = LinkedHashSet<Pair<String, String>>()

        for (rawLine in dumpsysOutput.lineSequence()) {
            val headerMatch = DISPLAY_HEADER_REGEX.find(rawLine)
            if (headerMatch != null) {
                currentDisplayId = headerMatch.groupValues[1].toIntOrNull()
                continue
            }
            if (currentDisplayId != targetDisplayId) continue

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

    fun parseTopComponentForDisplay(dumpsysOutput: String, targetDisplayId: Int): Pair<String, String>? =
        parseVisibleComponentsForDisplay(dumpsysOutput, targetDisplayId).firstOrNull()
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
        val dm = context.getSystemService(DisplayManager::class.java)
        val disp = dm?.getDisplay(Display.DEFAULT_DISPLAY)
        val ctxMetrics = disp?.let { runCatching { context.createDisplayContext(it).resources.displayMetrics }.getOrNull() }
            ?: context.resources.displayMetrics
        val w = ctxMetrics?.widthPixels?.takeIf { it > 0 } ?: 1080
        val h = ctxMetrics?.heightPixels?.takeIf { it > 0 } ?: 2400
        return w to h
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
