package dev.tanner.osmat

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.activity.result.contract.ActivityResultContracts
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.Lifecycle
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal class OsmatDictation(
    private val activity: FragmentActivity,
    private val emit: (String) -> Unit,
) {
    private var requestId: String? = null
    private var recognizer: SpeechRecognizer? = null
    private var mandarin: MandarinDictation? = null
    private var pendingLanguage: String? = null
    private var resumeLanguage: String? = null
    private var externalRequest: String? = null
    private val handler = Handler(Looper.getMainLooper())
    private val timeout = Runnable { complete("error", "timeout") }
    private val permission = activity.registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val language = pendingLanguage ?: return@registerForActivityResult
        pendingLanguage = null
        if (granted) resumeLanguage = language else complete("error", "not-allowed")
        if (activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) onResume()
    }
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
        } else if (activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            pendingLanguage = language
            permission.launch(Manifest.permission.RECORD_AUDIO)
        } else if (chinese) {
            val id = requestId ?: return
            handler.postDelayed(timeout, 30_000)
            mandarin = MandarinDictation(activity) { phase, text ->
                if (requestId == id) {
                    handler.removeCallbacks(timeout)
                    if (phase == "final" || phase == "error") complete(phase, text) else send(phase, text)
                }
            }.also { it.start() }
        } else listen(language, local)
    }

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
        if (discard) cancel() else mandarin?.stop() ?: recognizer?.stopListening()
    }

    fun onPause() {
        if (recognizer != null || mandarin != null) cancel()
    }

    fun cancel() {
        if (requestId == null) return
        complete("error", "aborted")
    }

    private fun complete(phase: String, text: String) {
        send(phase, text)
        requestId = null
        pendingLanguage = null
        resumeLanguage = null
        mandarin?.stop()
        mandarin = null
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
        emit(buildJsonObject {
            put("id", id)
            put("phase", phase)
            put("text", text)
        }.toString())
    }

    private fun transcript(results: Bundle?): String =
        results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty()
}
