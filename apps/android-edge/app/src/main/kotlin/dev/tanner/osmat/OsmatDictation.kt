package dev.tanner.osmat

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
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
    private var pendingLanguage: String? = null
    private val permission = activity.registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val language = pendingLanguage ?: return@registerForActivityResult
        pendingLanguage = null
        if (granted) listen(language) else complete("error", "not-allowed")
    }

    fun start(id: String, language: String) {
        cancel()
        requestId = id
        if (!activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
            complete("error", "aborted")
        } else if (!SpeechRecognizer.isRecognitionAvailable(activity)) {
            complete("error", "unsupported")
        } else if (activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            listen(language)
        } else {
            pendingLanguage = language
            permission.launch(Manifest.permission.RECORD_AUDIO)
        }
    }

    private fun listen(language: String) {
        val id = requestId ?: return
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, language)
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        }
        try {
            val engine = SpeechRecognizer.createSpeechRecognizer(activity)
            recognizer = engine
            engine.setRecognitionListener(object : RecognitionListener {
                override fun onReadyForSpeech(params: Bundle?) {
                    if (requestId == id) send("listening")
                }

                override fun onPartialResults(partialResults: Bundle?) {
                    if (requestId == id) send("partial", transcript(partialResults))
                }

                override fun onEndOfSpeech() {
                    if (requestId == id) send("processing")
                }

                override fun onResults(results: Bundle?) {
                    if (requestId == id) complete("final", transcript(results))
                }

                override fun onError(error: Int) {
                    if (requestId != id) return
                    val code = when (error) {
                        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "not-allowed"
                        SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "no-speech"
                        SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "network"
                        SpeechRecognizer.ERROR_AUDIO -> "audio-capture"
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
            engine.startListening(intent)
        } catch (_: SecurityException) {
            complete("error", "not-allowed")
        } catch (_: RuntimeException) {
            complete("error", "unsupported")
        }
    }

    fun finish(id: String, discard: Boolean) {
        if (requestId != id) return
        if (discard) cancel() else recognizer?.stopListening()
    }

    fun onPause() {
        if (recognizer != null) cancel()
    }

    fun cancel() {
        if (requestId == null) return
        complete("error", "aborted")
    }

    private fun complete(phase: String, text: String) {
        send(phase, text)
        requestId = null
        pendingLanguage = null
        if (phase == "error" && text == "aborted") recognizer?.cancel()
        recognizer?.destroy()
        recognizer = null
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
