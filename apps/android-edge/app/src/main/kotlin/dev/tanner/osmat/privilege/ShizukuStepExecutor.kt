package dev.tanner.osmat.privilege

import android.content.Context
import dev.tanner.osmat.keepalive.OsmatWorkOverlayManager
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.job
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.security.MessageDigest
import java.util.Base64
import java.util.Locale
import kotlin.math.roundToInt

/**
 * Convergent 3-tool Android screen automation executor (`launchApp`, `observeScreen`, `executeActions`).
 *
 * Author: Tanner
 *
 * Enforces `CashierHardFence` fail-closed inspection over foreground packages, password nodes,
 * and visible labels; SHA-256 screenshot deduplication; `STALE_ELEMENT` invalidation after any
 * mutating step; and structured `{ ok: false, recoverable: true, code, detail }` error reporting.
 */
class ShizukuStepExecutor(
    private val context: Context?,
    private val backend: StepBackend,
    internal val controller: ShizukuController,
    private val settleDelayMs: Long = 220L,
    private val virtualDisplayFactory: () -> ShizukuController.VirtualDisplaySession? = {
        context?.let { controller.createVirtualDisplaySession(it) }
    },
) {

    constructor(context: Context, binderManager: ShizukuBinderManager = ShizukuBinderManager.getInstance(context)) : this(
        context = context.applicationContext,
        backend = BinderStepBackend(context.applicationContext, binderManager),
        controller = binderManager.controller,
    ) {
        binderManager.registerKillCallback { resetCachedState() }
    }

    interface StepBackend {
        fun refreshStatus(): ShizukuBinderManager.ShizukuStatusSnapshot
        suspend fun dumpUiXml(displayId: Int): ShizukuBinderManager.ShizukuXmlDumpResult
        suspend fun captureScreenshotBytes(displayId: Int): ByteArray
        suspend fun exec(argv: List<String>, timeoutMs: Long = 12_000L, idempotent: Boolean = false): ShizukuBinderManager.ShizukuExecResult
        suspend fun setClipboardText(text: String): Boolean
        fun resolveLaunchComponent(query: String): Pair<String, String>?
        fun displaySize(displayId: Int): Pair<Int, Int>
        fun activeDisplayId(): Int? = null
        fun attachStepJob(job: kotlinx.coroutines.Job?) {}
    }

    private val mutex = Mutex()

    @Volatile
    private var cachedScreen: ShizukuUiTreeParser.ParsedUiScreen? = null

    @Volatile
    private var activePackage: String = ""

    @Volatile
    private var activeActivity: String = ""

    @Volatile
    private var lastScreenshotSha256: String? = null

    @Volatile
    private var virtualDisplaySession: ShizukuController.VirtualDisplaySession? = null

    @Volatile
    private var lastObservedDisplayId: Int? = null

    private fun closeVirtualDisplaySession() {
        runCatching { virtualDisplaySession?.close() }
        virtualDisplaySession = null
        if ((lastObservedDisplayId ?: 0) > 0) {
            lastObservedDisplayId = null
        }
    }

    private fun resolveActionDisplayId(): Int {
        val activeVdId = (virtualDisplaySession?.displayId ?: backend.activeDisplayId())?.takeIf { it > 0 }
        val observed = lastObservedDisplayId
        return when {
            observed == 0 -> 0
            observed != null && observed > 0 && observed == activeVdId -> observed
            else -> activeVdId ?: 0
        }
    }

    fun resetCachedState() {
        cachedScreen = null
        lastObservedDisplayId = null
        lastScreenshotSha256 = null
        activePackage = ""
        activeActivity = ""
        closeVirtualDisplaySession()
    }

    suspend fun launchApp(
        packageName: String,
        displayMode: String = MODE_MAIN_SCREEN,
        includeScreenshot: Boolean = false,
    ): JsonObject = mutex.withLock {
        val job = currentCoroutineContext().job
        backend.attachStepJob(job)
        try {
            checkActuationPreflight()?.let { return@withLock it }
            val query = packageName.trim()
            if (query.isEmpty()) {
                return@withLock errorJson("INVALID_ARGS", "packageName is required.", recoverable = false)
            }
            val earlyPkg = COMMON_ALIASES[query.lowercase(Locale.ROOT)] ?: query.substringBefore('/')
            val preFence = CashierHardFence.evaluateScreen(earlyPkg, null, emptyList(), hasPasswordNode = false)
            if (preFence.blocked) {
                return@withLock fenceBlockedJson(preFence)
            }

            val resolved = resolveComponentOrViaCmd(query)
                ?: return@withLock errorJson("NOT_FOUND", "App '$query' was not found on this device.", recoverable = true)
            val (targetPkg, component) = resolved

            val resolvedFence = CashierHardFence.evaluateScreen(targetPkg, component, emptyList(), hasPasswordNode = false)
            if (resolvedFence.blocked) {
                return@withLock fenceBlockedJson(resolvedFence)
            }

            val useVd = displayMode.equals(MODE_VIRTUAL_DISPLAY, ignoreCase = true)
            var createdVdInCall = false
            val targetDisplayId = if (useVd) {
                val vd = virtualDisplaySession ?: virtualDisplayFactory()?.also {
                    virtualDisplaySession = it
                    createdVdInCall = true
                }
                vd?.displayId ?: return@withLock errorJson(
                    "VIRTUAL_DISPLAY_UNAVAILABLE",
                    "Failed to allocate isolated VirtualDisplay.",
                    recoverable = true,
                )
            } else {
                closeVirtualDisplaySession()
                0
            }

            val argv = if (targetDisplayId > 0) {
                listOf("am", "start", "-W", "--activity-multiple-task", "--display", targetDisplayId.toString(), "-n", component)
            } else {
                listOf("am", "start", "-W", "-n", component)
            }
            val execRes = backend.exec(argv, timeoutMs = 12_000L, idempotent = false)
            if (!execRes.ok) {
                if (createdVdInCall) closeVirtualDisplaySession()
                return@withLock errorJson(
                    execRes.binderError ?: "LAUNCH_FAILED",
                    execRes.stderr.ifBlank { execRes.stdout }.ifBlank { "am start failed for $component" },
                    recoverable = true,
                )
            }

            activePackage = targetPkg
            activeActivity = component
            cachedScreen = null
            if (settleDelayMs > 0) delay(settleDelayMs)
            observeInternal(targetDisplayId, if (targetDisplayId > 0) MODE_VIRTUAL_DISPLAY else MODE_MAIN_SCREEN, includeScreenshot)
        } finally {
            backend.attachStepJob(null)
        }
    }

    suspend fun observeScreen(
        includeScreenshot: Boolean = false,
        displayMode: String? = null,
    ): JsonObject = mutex.withLock {
        val status = backend.refreshStatus()
        if (!status.binderAlive) {
            return@withLock errorJson("SHIZUKU_NOT_RUNNING", status.lastError ?: "Shizuku service is not running.", recoverable = true)
        }
        if (!status.permissionGranted) {
            return@withLock errorJson("SHIZUKU_PERMISSION_NEEDED", "Shizuku permission has not been granted.", recoverable = true)
        }
        if (controller.isKeyguardLocked()) {
            return@withLock errorJson("USER_UNLOCK_REQUIRED", "Device keyguard is locked; unlock screen to observe.", recoverable = true)
        }
        val requestedMode = displayMode?.trim().orEmpty()
        val activeVdId = (virtualDisplaySession?.displayId ?: backend.activeDisplayId())?.takeIf { it > 0 }
        val targetDisplayId = when {
            requestedMode.isEmpty() -> activeVdId ?: 0
            requestedMode.equals(MODE_MAIN_SCREEN, ignoreCase = true) -> 0
            requestedMode.equals(MODE_VIRTUAL_DISPLAY, ignoreCase = true) -> activeVdId ?: return@withLock errorJson(
                "VIRTUAL_DISPLAY_UNAVAILABLE",
                "No active VirtualDisplay session is available to observe.",
                recoverable = true,
            )
            else -> activeVdId ?: 0
        }
        val modeLabel = if (targetDisplayId > 0) MODE_VIRTUAL_DISPLAY else MODE_MAIN_SCREEN
        observeInternal(targetDisplayId, modeLabel, includeScreenshot)
    }

    suspend fun executeActions(
        actions: List<String>,
        includeScreenshot: Boolean = false,
    ): JsonObject = mutex.withLock {
        val job = currentCoroutineContext().job
        backend.attachStepJob(job)
        try {
            checkActuationPreflight()?.let { return@withLock it }
            if (actions.isEmpty()) {
                return@withLock errorJson("INVALID_ARGS", "actions list must not be empty.", recoverable = true)
            }

            val displayId = resolveActionDisplayId()
            val modeLabel = if (displayId > 0) MODE_VIRTUAL_DISPLAY else MODE_MAIN_SCREEN

            var currentScreen = when (val verified = captureAndVerifyLiveScreen(displayId, modeLabel, "before batch")) {
                is LiveScreenVerification.Blocked -> return@withLock verified.error
                is LiveScreenVerification.Verified -> verified.screen
            }

            var needsLiveVerification = false
            var pendingSettle = false
            val stepLogs = ArrayList<JsonObject>(actions.size)

            for ((idx, rawAction) in actions.withIndex()) {
                if (!controller.isArmed) {
                    return@withLock withSteps(
                        errorJson("SHIZUKU_DISARMED", "Shizuku was disarmed mid-batch.", recoverable = true),
                        stepLogs,
                    )
                }
                if (controller.isKeyguardLocked()) {
                    return@withLock withSteps(
                        errorJson("USER_UNLOCK_REQUIRED", "Device locked during action batch.", recoverable = true),
                        stepLogs,
                    )
                }
                val actionLine = rawAction.trim()
                if (actionLine.isEmpty()) continue

                val isWaitAction = actionLine.lowercase(Locale.ROOT).startsWith("wait ")
                if (needsLiveVerification && !isWaitAction) {
                    if (pendingSettle && settleDelayMs > 0) delay(settleDelayMs)
                    currentScreen = when (val verified = captureAndVerifyLiveScreen(displayId, modeLabel, "mid-batch")) {
                        is LiveScreenVerification.Blocked -> return@withLock withSteps(verified.error, stepLogs)
                        is LiveScreenVerification.Verified -> verified.screen
                    }
                    needsLiveVerification = false
                    pendingSettle = false
                }

                val stepErr = runSingleAction(
                    actionLine = actionLine,
                    stepIndex = idx + 1,
                    displayId = displayId,
                    modeLabel = modeLabel,
                    currentScreen = currentScreen,
                    stepLogs = stepLogs,
                    onWaited = { waited ->
                        needsLiveVerification = true
                        if (waited >= settleDelayMs) pendingSettle = false
                    },
                    onMutated = {
                        cachedScreen = null
                        needsLiveVerification = true
                        pendingSettle = true
                        controller.touchArmedActivity()
                    },
                )
                if (stepErr != null) return@withLock withSteps(stepErr, stepLogs)
            }

            if (pendingSettle && settleDelayMs > 0) delay(settleDelayMs)
            val postObs = observeInternal(displayId, modeLabel, includeScreenshot)
            withSteps(postObs, stepLogs)
        } finally {
            backend.attachStepJob(null)
        }
    }

    private suspend fun runSingleAction(
        actionLine: String,
        stepIndex: Int,
        displayId: Int,
        modeLabel: String,
        currentScreen: ShizukuUiTreeParser.ParsedUiScreen,
        stepLogs: MutableList<JsonObject>,
        onWaited: (Long) -> Unit,
        onMutated: () -> Unit,
    ): JsonObject? {
        val lower = actionLine.lowercase(Locale.ROOT)
        return when {
            lower.startsWith("wait ") -> {
                val ms = actionLine.substring(5).trim().toLongOrNull()?.coerceIn(0L, 10_000L)
                    ?: return errorJson("INVALID_ACTION", "Invalid wait duration: $actionLine", recoverable = true)
                delay(ms)
                onWaited(ms)
                stepLogs.add(stepLogJson(stepIndex, actionLine, ok = true))
                null
            }

            lower.startsWith("tap ") -> {
                val arg = actionLine.substring(4).trim()
                when {
                    arg.startsWith("#") -> {
                        val elId = arg.removePrefix("#").toIntOrNull()
                            ?: return errorJson("INVALID_ACTION", "Malformed element id: $arg", recoverable = true)
                        // Only an observation returned to the caller establishes the numbering.
                        val observed = cachedScreen
                        val el = currentScreen.findById(elId)
                        if (observed == null || observed.displayId != displayId ||
                            observed.width != currentScreen.width || observed.height != currentScreen.height ||
                            observed.packageName != currentScreen.packageName || observed.activity != currentScreen.activity ||
                            el == null || observed.findById(elId) != el
                        ) {
                            cachedScreen = null
                            return errorJson("STALE_ELEMENT", "Call observeScreen again before tapping $arg.", recoverable = true)
                        }
                        dispatchInput(displayId, listOf("tap", el.centerX.toString(), el.centerY.toString()), stepIndex, actionLine, stepLogs, onMutated, el.centerX, el.centerY)
                    }

                    (arg.startsWith("\"") && arg.endsWith("\"") && arg.length >= 2) ||
                        (arg.startsWith("'") && arg.endsWith("'") && arg.length >= 2) -> {
                        val label = arg.substring(1, arg.length - 1)
                        val el = currentScreen.findByText(label) ?: run {
                            val refreshed = when (val verified = captureAndVerifyLiveScreen(displayId, modeLabel, "during text lookup")) {
                                is LiveScreenVerification.Blocked -> return verified.error
                                is LiveScreenVerification.Verified -> verified.screen
                            }
                            refreshed.findByText(label)
                        } ?: return errorJson("NOT_FOUND", "Element matching \"$label\" not found.", recoverable = true)
                        dispatchInput(displayId, listOf("tap", el.centerX.toString(), el.centerY.toString()), stepIndex, actionLine, stepLogs, onMutated, el.centerX, el.centerY)
                    }

                    else -> {
                        val parts = arg.split(Regex("\\s+"))
                        if (parts.size != 2) {
                            return errorJson("INVALID_ACTION", "Expected `tap #id`, `tap \"text\"`, or `tap x y`: $actionLine", recoverable = true)
                        }
                        val rawX = parts[0].toDoubleOrNull()?.takeIf { it.isFinite() }
                            ?: return errorJson("INVALID_ACTION", "Invalid X in $actionLine", recoverable = true)
                        val rawY = parts[1].toDoubleOrNull()?.takeIf { it.isFinite() }
                            ?: return errorJson("INVALID_ACTION", "Invalid Y in $actionLine", recoverable = true)
                        val screenW = currentScreen.width
                        val screenH = currentScreen.height
                        val px = if ('.' in parts[0] && rawX in 0.0..1.0) (rawX * screenW).roundToInt() else rawX.roundToInt()
                        val py = if ('.' in parts[1] && rawY in 0.0..1.0) (rawY * screenH).roundToInt() else rawY.roundToInt()
                        val clampedX = px.coerceIn(0, (screenW - 1).coerceAtLeast(0))
                        val clampedY = py.coerceIn(0, (screenH - 1).coerceAtLeast(0))
                        dispatchInput(displayId, listOf("tap", clampedX.toString(), clampedY.toString()), stepIndex, actionLine, stepLogs, onMutated, clampedX, clampedY)
                    }
                }
            }

            lower.startsWith("swipe ") -> {
                val nums = actionLine.substring(6).trim().split(Regex("\\s+"))
                if (nums.size !in 4..5) return errorJson("INVALID_ACTION", "Expected `swipe x1 y1 x2 y2 [ms]`: $actionLine", recoverable = true)
                val x1 = nums[0].toIntOrNull() ?: return errorJson("INVALID_ACTION", "Invalid swipe x1", recoverable = true)
                val y1 = nums[1].toIntOrNull() ?: return errorJson("INVALID_ACTION", "Invalid swipe y1", recoverable = true)
                val x2 = nums[2].toIntOrNull() ?: return errorJson("INVALID_ACTION", "Invalid swipe x2", recoverable = true)
                val y2 = nums[3].toIntOrNull() ?: return errorJson("INVALID_ACTION", "Invalid swipe y2", recoverable = true)
                val dur = (nums.getOrNull(4)?.toLongOrNull() ?: 320L).coerceIn(50L, 5_000L)
                dispatchInput(displayId, listOf("swipe", x1.toString(), y1.toString(), x2.toString(), y2.toString(), dur.toString()), stepIndex, actionLine, stepLogs, onMutated)
            }

            lower.startsWith("scroll ") -> {
                val dir = actionLine.substring(7).trim().lowercase(Locale.ROOT)
                val screenW = currentScreen.width
                val screenH = currentScreen.height
                val coords = when (dir) {
                    "down" -> listOf(screenW / 2, (screenH * 0.75).roundToInt(), screenW / 2, (screenH * 0.25).roundToInt())
                    "up" -> listOf(screenW / 2, (screenH * 0.25).roundToInt(), screenW / 2, (screenH * 0.75).roundToInt())
                    "left" -> listOf((screenW * 0.80).roundToInt(), screenH / 2, (screenW * 0.20).roundToInt(), screenH / 2)
                    "right" -> listOf((screenW * 0.20).roundToInt(), screenH / 2, (screenW * 0.80).roundToInt(), screenH / 2)
                    else -> return errorJson("INVALID_ACTION", "Unsupported scroll direction '$dir'", recoverable = true)
                }
                dispatchInput(displayId, listOf("swipe", coords[0].toString(), coords[1].toString(), coords[2].toString(), coords[3].toString(), "340"), stepIndex, actionLine, stepLogs, onMutated)
            }

            lower.startsWith("type ") -> {
                val rawText = unquoteActionArg(actionLine.substring(5).trim())
                if (rawText.isEmpty()) return errorJson("INVALID_ACTION", "type text must not be empty", recoverable = true)
                if (isDirectAsciiSafe(rawText)) {
                    val escaped = rawText.replace(" ", "%s")
                    dispatchInput(displayId, listOf("text", escaped), stepIndex, actionLine, stepLogs, onMutated)
                } else {
                    if (!backend.setClipboardText(rawText)) {
                        return errorJson("INPUT_FAILED", "Clipboard staging failed for Unicode text.", recoverable = true)
                    }
                    delay(80L)
                    dispatchInput(displayId, listOf("keyevent", KEYCODE_PASTE.toString()), stepIndex, actionLine, stepLogs, onMutated)
                }
            }

            lower.startsWith("key ") -> {
                val keyName = actionLine.substring(4).trim().lowercase(Locale.ROOT)
                val keyCode = KEY_MAP[keyName] ?: keyName.toIntOrNull()
                    ?: return errorJson("INVALID_ACTION", "Unsupported key '$keyName'", recoverable = true)
                dispatchInput(displayId, listOf("keyevent", keyCode.toString()), stepIndex, actionLine, stepLogs, onMutated)
            }

            else -> errorJson("INVALID_ACTION", "Unrecognized action syntax: $actionLine", recoverable = true)
        }
    }

    private suspend fun dispatchInput(
        displayId: Int,
        subArgs: List<String>,
        stepIndex: Int,
        rawAction: String,
        stepLogs: MutableList<JsonObject>,
        onMutated: () -> Unit,
        x: Int? = null,
        y: Int? = null,
    ): JsonObject? {
        checkActuationPreflight()?.let { return it }
        val argv = buildList(subArgs.size + 3) {
            add("input")
            if (displayId > 0) {
                add("-d")
                add(displayId.toString())
            }
            addAll(subArgs)
        }
        val firstCmd = subArgs.firstOrNull()?.lowercase(Locale.ROOT).orEmpty()
        val isPointerActuation = firstCmd == "tap" || firstCmd == "swipe" || firstCmd == "draganddrop" || firstCmd == "motionevent"
        val res = if (displayId == 0 && context != null && isPointerActuation) {
            OsmatWorkOverlayManager.runWithOverlayHidden {
                backend.exec(argv, timeoutMs = 10_000L, idempotent = false)
            }
        } else {
            backend.exec(argv, timeoutMs = 10_000L, idempotent = false)
        }
        onMutated()
        stepLogs.add(stepLogJson(stepIndex, rawAction, ok = res.ok, x = x, y = y))
        return if (res.ok) {
            null
        } else {
            errorJson(
                res.binderError ?: "INPUT_FAILED",
                res.stderr.ifBlank { res.stdout }.ifBlank { "input command failed: $rawAction" },
                recoverable = true,
            )
        }
    }

    private suspend fun observeInternal(
        displayId: Int,
        modeLabel: String,
        includeScreenshot: Boolean,
    ): JsonObject {
        val (w, h) = backend.displaySize(displayId)
        val parsed = captureParsedTree(displayId, modeLabel, w, h)
        val fence = evaluateFence(parsed)
        if (fence.blocked) {
            cachedScreen = null
            lastObservedDisplayId = null
            if (displayId > 0 && fence.requiresMainScreenHandoff) {
                closeVirtualDisplaySession()
            }
            val reason = fence.reasonCode ?: "CASHIER_FENCE"
            val redactedScreen = buildJsonObject {
                if (parsed.packageName.isNotBlank()) {
                    put("package", parsed.packageName)
                    put("packageName", parsed.packageName)
                }
                put("width", parsed.width)
                put("height", parsed.height)
                put("displayId", parsed.displayId)
                put("mode", parsed.mode)
                put("hasPasswordNode", parsed.hasPasswordNode)
                put("totalElements", 0)
                put("elements", JsonArray(emptyList()))
                put("textPreview", REDACTED_FENCE_PREVIEW)
                put("redacted", true)
            }
            return buildJsonObject {
                put("ok", false)
                put("code", "CASHIER_HARD_FENCE_BLOCKED")
                put("armed", controller.isArmed)
                put("recoverable", false)
                put("fenceBlocked", true)
                put("fenceReason", reason)
                put("reasonCode", reason)
                put("activePackage", parsed.packageName)
                put("matchedSignal", fence.matchedSignal ?: "")
                put("requiresMainScreenHandoff", true)
                put("detail", "Blocked by CashierHardFence ($reason: ${fence.matchedSignal}); handoff to physical Display 0 required.")
                put("screen", redactedScreen)
            }
        }
        if (displayId == 0 && parsed.uiTreeNote?.startsWith(NOTE_UI_DUMP_ERROR_PREFIX) == true) {
            cachedScreen = null
            lastObservedDisplayId = null
            return buildJsonObject {
                put("ok", false)
                put("code", "UNVERIFIED_MAIN_DISPLAY_SURFACE")
                put("armed", controller.isArmed)
                put("recoverable", true)
                put("activePackage", parsed.packageName)
                put(
                    "detail",
                    "Main display UI tree dump failed (${parsed.uiTreeNote}); refusing unverified observation.",
                )
            }
        }
        cachedScreen = parsed
        lastObservedDisplayId = displayId

        var screenshotB64: String? = null
        var screenshotHash: String? = null
        var screenshotDeduplicated = false
        val shouldCapture = includeScreenshot || displayId > 0
        if (shouldCapture) {
            val vdBytes = if (displayId > 0 && virtualDisplaySession?.displayId == displayId) {
                virtualDisplaySession?.captureJpegBytes() ?: ByteArray(0)
            } else {
                ByteArray(0)
            }
            val bytes = if (vdBytes.isNotEmpty()) {
                vdBytes
            } else if (displayId == 0 && context != null) {
                OsmatWorkOverlayManager.runWithOverlayHidden { backend.captureScreenshotBytes(displayId) }
            } else {
                backend.captureScreenshotBytes(displayId)
            }
            if (bytes.isNotEmpty()) {
                val sha = sha256Hex(bytes)
                screenshotHash = sha
                if (sha == lastScreenshotSha256) {
                    screenshotDeduplicated = true
                } else {
                    lastScreenshotSha256 = sha
                    screenshotB64 = Base64.getEncoder().encodeToString(bytes)
                }
            }
        }

        return buildJsonObject {
            put("ok", true)
            put("code", "OK")
            put("armed", controller.isArmed)
            put("screen", parsed.toJson())
            if (screenshotHash != null) {
                put("screenshotSha256", screenshotHash)
                put("screenshotUnchanged", screenshotDeduplicated)
            }
            if (screenshotB64 != null) {
                put("screenshotBase64", screenshotB64)
                put("screenshotMime", "image/jpeg")
            }
        }
    }

    private suspend fun captureParsedTree(
        displayId: Int,
        modeLabel: String,
        width: Int,
        height: Int,
    ): ShizukuUiTreeParser.ParsedUiScreen {
        if (!controller.canDumpUiXml(displayId)) {
            val visibleComps = queryVisibleComponentsForDisplay(displayId)
            val topComp = visibleComps.firstOrNull()
            val visiblePackages = visibleComps.mapTo(LinkedHashSet()) { it.first }
            val visibleActivities = visibleComps.mapTo(LinkedHashSet()) { it.second }
            if (topComp != null) {
                activePackage = topComp.first
                activeActivity = topComp.second
            }
            return ShizukuUiTreeParser.ParsedUiScreen(
                packageName = topComp?.first ?: activePackage,
                activity = topComp?.second ?: activeActivity,
                width = width,
                height = height,
                displayId = displayId,
                mode = modeLabel,
                elements = emptyList(),
                totalElements = 0,
                uiTreeNote = if (topComp != null) "virtual_display_visual_only" else NOTE_VD_TOP_UNKNOWN,
                allRawPackages = visiblePackages,
                allRawActivities = visibleActivities,
            )
        }
        val visibleComps = queryVisibleComponentsForDisplay(0)
        val topComp = visibleComps.firstOrNull()
        val visiblePackages = visibleComps.mapTo(LinkedHashSet()) { it.first }
        val visibleActivities = visibleComps.mapTo(LinkedHashSet()) { it.second }
        if (topComp != null) {
            activePackage = topComp.first
            activeActivity = topComp.second
        }
        val dump = backend.dumpUiXml(0)
        if (!dump.ok) {
            return ShizukuUiTreeParser.ParsedUiScreen(
                packageName = topComp?.first ?: activePackage,
                activity = topComp?.second ?: activeActivity,
                width = width,
                height = height,
                displayId = 0,
                mode = modeLabel,
                elements = emptyList(),
                totalElements = 0,
                uiTreeNote = "$NOTE_UI_DUMP_ERROR_PREFIX${dump.error ?: "unknown"}",
                allRawPackages = visiblePackages,
                allRawActivities = visibleActivities,
            )
        }
        val parsed = ShizukuUiTreeParser.parse(
            xml = dump.xml,
            width = width,
            height = height,
            displayId = 0,
            mode = modeLabel,
            fallbackPackage = topComp?.first ?: activePackage,
            fallbackActivity = topComp?.second ?: activeActivity,
        )
        if (parsed.packageName.isNotBlank()) activePackage = parsed.packageName
        return if (topComp != null) {
            parsed.copy(
                activity = topComp.second,
                allRawPackages = parsed.allRawPackages + visiblePackages,
                allRawActivities = parsed.allRawActivities + visibleActivities,
            )
        } else {
            parsed
        }
    }

    private suspend fun queryVisibleComponentsForDisplay(displayId: Int): List<Pair<String, String>> {
        val res = backend.exec(listOf("dumpsys", "activity", "activities"), timeoutMs = 4_000L, idempotent = true)
        if (!res.ok || res.stdout.isBlank()) return emptyList()
        return ShizukuDisplayInspector.parseVisibleComponentsForDisplay(res.stdout, displayId)
    }

    private suspend fun resolveComponentOrViaCmd(query: String): Pair<String, String>? {
        backend.resolveLaunchComponent(query)?.let { return it }
        val candidatePkg = COMMON_ALIASES[query.lowercase(Locale.ROOT)] ?: query
        if (!PACKAGE_REGEX.matches(candidatePkg)) return null
        val res = backend.exec(listOf("cmd", "package", "resolve-activity", "--brief", candidatePkg), timeoutMs = 5_000L, idempotent = true)
        if (!res.ok) return null
        val compLine = res.stdout.lineSequence().map { it.trim() }.lastOrNull { COMPONENT_REGEX.matches(it) } ?: return null
        return compLine.substringBefore('/') to compLine
    }

    private fun checkActuationPreflight(): JsonObject? {
        if (!controller.isArmed) {
            return errorJson("SHIZUKU_DISARMED", "Shizuku actuator is disarmed; arm before executing actions.", recoverable = true)
        }
        if (controller.isKeyguardLocked()) {
            return errorJson("USER_UNLOCK_REQUIRED", "Device keyguard is locked; unlock screen first.", recoverable = true)
        }
        val st = backend.refreshStatus()
        if (!st.binderAlive) {
            return errorJson("SHIZUKU_NOT_RUNNING", st.lastError ?: "Shizuku service is not running.", recoverable = true)
        }
        if (!st.permissionGranted) {
            return errorJson("SHIZUKU_PERMISSION_NEEDED", "Shizuku permission has not been granted.", recoverable = true)
        }
        return null
    }

    private sealed interface LiveScreenVerification {
        data class Verified(val screen: ShizukuUiTreeParser.ParsedUiScreen) : LiveScreenVerification
        data class Blocked(val error: JsonObject) : LiveScreenVerification
    }

    private suspend fun captureAndVerifyLiveScreen(
        displayId: Int,
        modeLabel: String,
        stage: String,
    ): LiveScreenVerification {
        val (screenW, screenH) = backend.displaySize(displayId)
        val screen = captureParsedTree(displayId, modeLabel, screenW, screenH)
        val fence = evaluateFence(screen)
        if (fence.blocked) {
            cachedScreen = null
            lastObservedDisplayId = null
            if (displayId > 0 && fence.requiresMainScreenHandoff) {
                closeVirtualDisplaySession()
            }
            return LiveScreenVerification.Blocked(fenceBlockedJson(fence))
        }
        if (displayId == 0 && screen.uiTreeNote?.startsWith(NOTE_UI_DUMP_ERROR_PREFIX) == true) {
            cachedScreen = null
            lastObservedDisplayId = null
            return LiveScreenVerification.Blocked(
                errorJson(
                    "UNVERIFIED_MAIN_DISPLAY_SURFACE",
                    "Main display UI tree dump failed $stage (${screen.uiTreeNote}); refusing blind actuation.",
                    recoverable = true,
                ),
            )
        }
        return LiveScreenVerification.Verified(screen)
    }

    private fun evaluateFence(screen: ShizukuUiTreeParser.ParsedUiScreen): CashierHardFence.FenceVerdict {
        val verdict = CashierHardFence.evaluateScreen(
            packageName = screen.packageName,
            activityName = screen.activity,
            visibleTexts = screen.allVisibleLabels(),
            hasPasswordNode = screen.hasPasswordNode,
            additionalPackages = screen.allPackages(),
            additionalActivities = screen.allActivities(),
        )
        if (verdict.blocked) return verdict
        if (screen.displayId > 0 && screen.uiTreeNote == NOTE_VD_TOP_UNKNOWN) {
            return CashierHardFence.FenceVerdict(
                blocked = true,
                reasonCode = "VIRTUAL_DISPLAY_UNVERIFIED_SURFACE",
                matchedSignal = "displayId=${screen.displayId}",
                requiresMainScreenHandoff = true,
            )
        }
        return verdict
    }

    private fun fenceBlockedJson(verdict: CashierHardFence.FenceVerdict): JsonObject = buildJsonObject {
        put("ok", false)
        put("recoverable", false)
        put("code", "CASHIER_HARD_FENCE_BLOCKED")
        put("reasonCode", verdict.reasonCode ?: "CASHIER_FENCE")
        put("matchedSignal", verdict.matchedSignal ?: "")
        put("requiresMainScreenHandoff", true)
        put("detail", "Blocked by CashierHardFence (${verdict.reasonCode}: ${verdict.matchedSignal}); handoff to physical Display 0 required.")
    }

    private fun errorJson(code: String, detail: String, recoverable: Boolean): JsonObject = buildJsonObject {
        put("ok", false)
        put("recoverable", recoverable)
        put("code", code)
        put("detail", detail)
    }

    private fun withSteps(payload: JsonObject, stepLogs: List<JsonObject>): JsonObject = buildJsonObject {
        for ((k, v) in payload) put(k, v)
        put("steps", JsonArray(stepLogs))
    }

    private fun stepLogJson(n: Int, action: String, ok: Boolean, x: Int? = null, y: Int? = null): JsonObject =
        buildJsonObject {
            put("n", n)
            put("action", action)
            put("ok", ok)
            if (x != null) put("x", x)
            if (y != null) put("y", y)
        }

    companion object {
        const val MODE_MAIN_SCREEN = "main_screen"
        const val MODE_VIRTUAL_DISPLAY = "virtual_display"
        const val REDACTED_FENCE_PREVIEW = "[REDACTED_BY_CASHIER_HARD_FENCE]"
        private const val NOTE_VD_TOP_UNKNOWN = "virtual_display_top_unknown"
        private const val NOTE_UI_DUMP_ERROR_PREFIX = "ui_dump_error:"
        private const val KEYCODE_PASTE = 279

        private val PACKAGE_REGEX = Regex("^[A-Za-z0-9_.]+$")
        internal val COMPONENT_REGEX = Regex("^[A-Za-z0-9_.$]+/[A-Za-z0-9_.$]+$")
        private val KEY_MAP = mapOf(
            "back" to 4, "home" to 3, "recent" to 187, "recents" to 187, "enter" to 66,
            "search" to 84, "del" to 67, "delete" to 67, "tab" to 61, "space" to 62, "esc" to 111,
        )
        internal val COMMON_ALIASES = mapOf(
            "微信" to "com.tencent.mm", "wechat" to "com.tencent.mm",
            "设置" to "com.android.settings", "settings" to "com.android.settings",
            "淘宝" to "com.taobao.taobao", "京东" to "com.jingdong.app.mall",
            "抖音" to "com.ss.android.ugc.aweme", "小红书" to "com.xingin.xhs",
            "bilibili" to "tv.danmaku.bili", "b站" to "tv.danmaku.bili", "哔哩哔哩" to "tv.danmaku.bili",
            "支付宝" to "com.eg.android.AlipayGphone", "alipay" to "com.eg.android.AlipayGphone",
            "termux" to "com.termux", "shizuku" to "moe.shizuku.privileged.api",
        )

        private fun unquoteActionArg(raw: String): String =
            if ((raw.startsWith("\"") && raw.endsWith("\"") || raw.startsWith("'") && raw.endsWith("'")) && raw.length >= 2) {
                raw.substring(1, raw.length - 1).replace("\\\"", "\"").replace("\\'", "'")
            } else {
                raw
            }

        internal fun isDirectAsciiSafe(text: String): Boolean =
            text.all { ch -> ch.code in 0x20..0x7E && ch !in setOf('%', '&', '|', ';', '<', '>', '`', '$', '\\', '"', '\'') }

        internal fun sha256Hex(bytes: ByteArray): String =
            MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
    }
}
