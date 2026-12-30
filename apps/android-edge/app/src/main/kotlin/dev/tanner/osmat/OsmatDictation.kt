package dev.tanner.osmat

import android.Manifest
import android.app.Activity
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.app.ActivityCompat
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.Lifecycle
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal interface DictationAudioFocus {
    fun request(onLoss: () -> Unit): Boolean
    fun abandon()
}

internal interface MandarinSessionHandle {
    fun stop()
}

internal fun shouldFlushOnAudioFocusChange(change: Int): Boolean =
    change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT

internal class AndroidDictationAudioFocus(
    private val context: Context,
    private val mainHandler: Handler,
) : DictationAudioFocus {
    private var focusRequest: AudioFocusRequest? = null

    override fun request(onLoss: () -> Unit): Boolean {
        val manager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return false
        abandon()
        val attributes = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ASSISTANCE_ACCESSIBILITY)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()
        // Keep AUDIOFOCUS_GAIN_TRANSIENT (instead of AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE, which
        // suppresses system notification chimes to reduce acoustic bleed but can mute urgent alerts
        // such as osmat_alerts_v3 on some Android ROMs) and ignore duckable focus loss.
        val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(attributes)
            .setOnAudioFocusChangeListener({ change ->
                if (shouldFlushOnAudioFocusChange(change)) {
                    onLoss()
                }
            }, mainHandler)
            .build()
        val granted = runCatching { manager.requestAudioFocus(request) }.getOrDefault(AudioManager.AUDIOFOCUS_REQUEST_FAILED)
        if (granted == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
            focusRequest = request
            return true
        }
        return false
    }

    override fun abandon() {
        val current = focusRequest ?: return
        focusRequest = null
        val manager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        runCatching { manager.abandonAudioFocusRequest(current) }
    }
}

internal class MandarinDictationCoordinator(
    private val audioFocus: DictationAudioFocus,
    private val hasAudioPermission: () -> Boolean,
    private val requestAudioPermission: () -> Unit,
    private val startMandarin: (emit: (String, String) -> Unit) -> MandarinSessionHandle,
    private val releaseCachedModel: () -> Unit,
    private val schedule: (delayMs: Long, action: () -> Unit) -> (() -> Unit),
    private val emitEvent: (id: String, phase: String, text: String) -> Unit,
    private val initTimeoutMs: Long = INIT_TIMEOUT_MS,
    private val flushTimeoutMs: Long = FLUSH_TIMEOUT_MS,
) {
    var requestId: String? = null
        private set
    var pendingPermission: Boolean = false
        private set
    private var mandarin: MandarinSessionHandle? = null
    private var flushing = false
    private var abortIfEmpty = false
    private var cancelTimer: (() -> Unit)? = null

    val isMandarinActive: Boolean
        get() = mandarin != null

    fun start(id: String) {
        cancel()
        requestId = id
        if (!hasAudioPermission()) {
            pendingPermission = true
            requestAudioPermission()
            return
        }
        beginMandarin(id)
    }

    fun startAuthorized(id: String) {
        cancel()
        requestId = id
        beginMandarin(id)
    }

    fun onPermissionResult(granted: Boolean) {
        if (!pendingPermission) return
        pendingPermission = false
        val id = requestId ?: return
        if (!granted) {
            complete("error", "not-allowed")
            return
        }
        beginMandarin(id)
    }

    fun finish(id: String, discard: Boolean) {
        if (requestId != id) return
        if (discard) cancel() else flushMandarin(abortOnEmpty = false)
    }

    fun onPause() {
        if (mandarin != null) flushMandarin(abortOnEmpty = true)
    }

    fun onStop() {
        releaseCachedModel()
    }

    @Suppress("DEPRECATION")
    fun onTrimMemory(level: Int) {
        if (level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW) {
            releaseCachedModel()
        }
    }

    fun onDestroy() {
        cancel()
        releaseCachedModel()
    }

    fun cancel() {
        if (requestId == null) return
        complete("error", "aborted")
    }

    private fun beginMandarin(id: String) {
        flushing = false
        abortIfEmpty = false
        val focusGranted = audioFocus.request {
            if (requestId == id && mandarin != null) flushMandarin(abortOnEmpty = true)
        }
        if (!focusGranted) {
            complete("error", "busy")
            return
        }
        replaceTimer(initTimeoutMs) {
            if (requestId == id) complete("error", "timeout")
        }
        mandarin = startMandarin { phase, text ->
            if (requestId != id) return@startMandarin
            if (!flushing) clearTimer()
            if (phase == "final") {
                if (flushing && abortIfEmpty && text.isBlank()) complete("error", "aborted")
                else complete("final", text)
            } else if (phase == "error") {
                complete("error", text)
            } else if (!flushing) {
                emitEvent(id, phase, text)
            }
        }
    }

    private fun flushMandarin(abortOnEmpty: Boolean) {
        val id = requestId ?: return
        val session = mandarin ?: return
        if (abortOnEmpty) abortIfEmpty = true
        if (flushing) return
        flushing = true
        replaceTimer(flushTimeoutMs) {
            if (requestId == id) complete("error", "aborted")
        }
        session.stop()
    }

    private fun complete(phase: String, text: String) {
        val id = requestId
        clearTimer()
        requestId = null
        pendingPermission = false
        flushing = false
        abortIfEmpty = false
        val session = mandarin
        mandarin = null
        audioFocus.abandon()
        if (id != null) emitEvent(id, phase, text)
        session?.stop()
    }

    private fun replaceTimer(delayMs: Long, action: () -> Unit) {
        clearTimer()
        cancelTimer = schedule(delayMs, action)
    }

    private fun clearTimer() {
        cancelTimer?.invoke()
        cancelTimer = null
    }

    companion object {
        const val INIT_TIMEOUT_MS = 30_000L
        const val FLUSH_TIMEOUT_MS = 2_500L
    }
}

internal enum class AudioPermissionAction {
    GRANTED,
    REQUEST_RUNTIME,
    OPEN_SETTINGS,
}

internal class AudioPermissionGate(
    private val hasPermission: () -> Boolean,
    private val shouldShowRationale: () -> Boolean,
    private val readAsked: () -> Boolean,
    private val writeAsked: (Boolean) -> Unit,
    private val readPermanentlyDenied: () -> Boolean,
    private val writePermanentlyDenied: (Boolean) -> Unit,
    private val launchRuntimeRequest: () -> Unit,
    private val openAppSettings: () -> Boolean,
) {
    fun requestOrProceed(): AudioPermissionAction {
        if (hasPermission()) {
            clearDeniedState()
            return AudioPermissionAction.GRANTED
        }
        val canShowRationale = shouldShowRationale()
        if (readPermanentlyDenied() && !canShowRationale) {
            openAppSettings()
            return AudioPermissionAction.OPEN_SETTINGS
        }
        writeAsked(true)
        launchRuntimeRequest()
        return AudioPermissionAction.REQUEST_RUNTIME
    }

    fun onPermissionResult(granted: Boolean) {
        if (granted) {
            clearDeniedState()
            return
        }
        if (readAsked() && !shouldShowRationale()) {
            writePermanentlyDenied(true)
        }
    }

    private fun clearDeniedState() {
        if (readPermanentlyDenied()) writePermanentlyDenied(false)
        if (readAsked()) writeAsked(false)
    }
}

internal class OsmatDictation(
    private val activity: FragmentActivity,
    private val emit: (String) -> Unit,
) {
    private var requestId: String? = null
    private var recognizer: SpeechRecognizer? = null
    private var pendingLanguage: String? = null
    private var resumeLanguage: String? = null
    private var externalRequest: String? = null
    private val handler = Handler(Looper.getMainLooper())
    private val timeout = Runnable { complete("error", "timeout") }
    private val mandarinCoordinator = MandarinDictationCoordinator(
        audioFocus = AndroidDictationAudioFocus(activity, handler),
        hasAudioPermission = {
            activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        },
        requestAudioPermission = {
            permission.launch(Manifest.permission.RECORD_AUDIO)
        },
        startMandarin = { onEvent ->
            val session = MandarinDictation(activity, onEvent)
            session.start()
            object : MandarinSessionHandle {
                override fun stop() = session.stop()
            }
        },
        releaseCachedModel = { MandarinDictation.releaseCachedModel() },
        schedule = { delayMs, action ->
            val runnable = Runnable { action() }
            handler.postDelayed(runnable, delayMs)
            val cancel: () -> Unit = { handler.removeCallbacks(runnable) }
            cancel
        },
        emitEvent = { id, phase, text ->
            emitPayload(id, phase, text)
            if (phase == "final" || phase == "error") {
                if (requestId == id) requestId = null
            }
        },
    )
    private val permission: ActivityResultLauncher<String> =
        activity.registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        audioPermissionGate.onPermissionResult(granted)
        val language = pendingLanguage ?: return@registerForActivityResult
        pendingLanguage = null
        if (granted) resumeLanguage = language else complete("error", "not-allowed")
        if (activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) onResume()
    }
    private val audioPermissionGate = AudioPermissionGate(
        hasPermission = {
            activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        },
        shouldShowRationale = {
            ActivityCompat.shouldShowRequestPermissionRationale(activity, Manifest.permission.RECORD_AUDIO)
        },
        readAsked = { readAudioPermFlag(KEY_AUDIO_PERM_ASKED) },
        writeAsked = { writeAudioPermFlag(KEY_AUDIO_PERM_ASKED, it) },
        readPermanentlyDenied = { readAudioPermFlag(KEY_AUDIO_PERM_PERMANENTLY_DENIED) },
        writePermanentlyDenied = { writeAudioPermFlag(KEY_AUDIO_PERM_PERMANENTLY_DENIED, it) },
        launchRuntimeRequest = { permission.launch(Manifest.permission.RECORD_AUDIO) },
        openAppSettings = { openAppSettings() },
    )
    private val external = activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val id = externalRequest ?: return@registerForActivityResult
        externalRequest = null
        if (requestId != id) return@registerForActivityResult
        if (result.resultCode == Activity.RESULT_OK) {
            complete("final", result.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull().orEmpty())
        } else complete("error", "aborted")
    }

    fun start(id: String, language: String, floating: Boolean) {
        cancel()
        requestId = id
        if (activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
            begin(language)
        } else if (floating) {
            resumeLanguage = language
            handler.postDelayed(timeout, 10_000)
            try {
                activity.startActivity(Intent(activity, MainActivity::class.java).apply {
                    addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                })
            } catch (_: RuntimeException) {
                complete("error", "failed")
            }
        } else complete("error", "aborted")
    }

    fun onResume() {
        val language = resumeLanguage ?: return
        resumeLanguage = null
        handler.removeCallbacks(timeout)
        begin(language)
    }

    private fun begin(language: String) {
        val chinese = language == "zh-CN" || language.startsWith("zh-Hans") || language == "zh-SG"
        val local = Build.VERSION.SDK_INT >= 31 && SpeechRecognizer.isOnDeviceRecognitionAvailable(activity)
        if (!chinese && !local && !SpeechRecognizer.isRecognitionAvailable(activity)) {
            launchSystemInput(language)
            return
        }
        pendingLanguage = language
        when (audioPermissionGate.requestOrProceed()) {
            AudioPermissionAction.GRANTED -> {
                pendingLanguage = null
                if (chinese) {
                    val id = requestId ?: return
                    mandarinCoordinator.startAuthorized(id)
                } else listen(language, local)
            }
            AudioPermissionAction.REQUEST_RUNTIME -> Unit
            AudioPermissionAction.OPEN_SETTINGS -> complete("error", "not-allowed")
        }
    }

    private fun readAudioPermFlag(key: String): Boolean = runCatching {
        activity.getSharedPreferences(DICTATION_PREFS_NAME, Context.MODE_PRIVATE)
            .getBoolean(key, false)
    }.getOrDefault(false)

    private fun writeAudioPermFlag(key: String, value: Boolean) {
        runCatching {
            activity.getSharedPreferences(DICTATION_PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(key, value)
                .apply()
        }
    }

    private fun openAppSettings(): Boolean = runCatching {
        val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
            data = Uri.fromParts("package", activity.packageName, null)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        activity.startActivity(intent)
        true
    }.getOrDefault(false)

    private fun speechIntent(language: String) =
        Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, language)
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        }

    private fun launchSystemInput(language: String) {
        externalRequest = requestId
        try {
            external.launch(speechIntent(language))
        } catch (_: RuntimeException) {
            externalRequest = null
            complete("error", "unsupported")
        }
    }

    private fun listen(language: String, local: Boolean) {
        var ready = false
        fun useDefault() {
            releaseRecognizer()
            if (SpeechRecognizer.isRecognitionAvailable(activity)) listen(language, false) else launchSystemInput(language)
        }
        try {
            val engine = if (local && Build.VERSION.SDK_INT >= 31) {
                SpeechRecognizer.createOnDeviceSpeechRecognizer(activity)
            } else SpeechRecognizer.createSpeechRecognizer(activity)
            recognizer = engine
            engine.setRecognitionListener(object : RecognitionListener {
                override fun onReadyForSpeech(params: Bundle?) {
                    if (recognizer !== engine) return
                    handler.removeCallbacks(timeout)
                    ready = true
                    send("listening")
                }

                override fun onPartialResults(partialResults: Bundle?) {
                    if (recognizer === engine) transcript(partialResults).takeIf { it.isNotBlank() }?.let { send("partial", it) }
                }

                override fun onEndOfSpeech() {
                    if (recognizer !== engine) return
                    handler.removeCallbacks(timeout)
                    handler.postDelayed(timeout, 12_000)
                    send("processing")
                }

                override fun onResults(results: Bundle?) {
                    if (recognizer === engine) complete("final", transcript(results))
                }

                override fun onError(error: Int) {
                    if (recognizer !== engine) return
                    val missingLanguage = error == SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED ||
                        error == SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE
                    if (local && (!ready || missingLanguage) && error != SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS &&
                        error != SpeechRecognizer.ERROR_AUDIO) {
                        useDefault()
                        return
                    }
                    val code = when (error) {
                        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "not-allowed"
                        SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "no-speech"
                        SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "network"
                        SpeechRecognizer.ERROR_AUDIO -> "audio-capture"
                        SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "busy"
                        SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED, SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE -> "language-not-supported"
                        else -> "failed"
                    }
                    complete("error", code)
                }

                override fun onBeginningOfSpeech() = Unit
                override fun onRmsChanged(rmsdB: Float) = Unit
                override fun onBufferReceived(buffer: ByteArray?) = Unit
                override fun onEvent(eventType: Int, params: Bundle?) = Unit
            })
            handler.postDelayed(timeout, 15_000)
            engine.startListening(speechIntent(language))
        } catch (_: SecurityException) {
            complete("error", "not-allowed")
        } catch (_: RuntimeException) {
            if (local) useDefault() else {
                releaseRecognizer()
                launchSystemInput(language)
            }
        }
    }

    fun finish(id: String, discard: Boolean) {
        if (requestId != id) return
        if (mandarinCoordinator.isMandarinActive) {
            mandarinCoordinator.finish(id, discard)
            return
        }
        if (discard) cancel() else recognizer?.stopListening()
    }

    fun onPause() {
        if (mandarinCoordinator.isMandarinActive) mandarinCoordinator.onPause()
        else if (recognizer != null) cancel()
    }

    fun onStop() {
        mandarinCoordinator.onStop()
    }

    fun onTrimMemory(level: Int) {
        mandarinCoordinator.onTrimMemory(level)
    }

    fun onDestroy() {
        cancel()
        mandarinCoordinator.onDestroy()
    }

    fun cancel() {
        if (mandarinCoordinator.requestId != null) {
            mandarinCoordinator.cancel()
        }
        if (requestId == null) return
        complete("error", "aborted")
    }

    private fun complete(phase: String, text: String) {
        send(phase, text)
        requestId = null
        pendingLanguage = null
        resumeLanguage = null
        releaseRecognizer(phase == "error")
    }

    private fun releaseRecognizer(cancel: Boolean = false) {
        handler.removeCallbacks(timeout)
        val engine = recognizer
        recognizer = null
        if (cancel) engine?.cancel()
        engine?.destroy()
    }

    private fun send(phase: String, text: String = "") {
        val id = requestId ?: return
        emitPayload(id, phase, text)
    }

    private fun emitPayload(id: String, phase: String, text: String) {
        emit(buildJsonObject {
            put("id", id)
            put("phase", phase)
            put("text", text)
        }.toString())
    }

    private fun transcript(results: Bundle?): String =
        results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty()

    companion object {
        private const val DICTATION_PREFS_NAME = "osmat_dictation_prefs"
        private const val KEY_AUDIO_PERM_ASKED = "record_audio_asked_v1"
        private const val KEY_AUDIO_PERM_PERMANENTLY_DENIED = "record_audio_permanently_denied_v1"
    }
}
