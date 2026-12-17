package dev.tanner.osmat

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import org.json.JSONObject
import org.vosk.Model
import org.vosk.Recognizer
import org.vosk.android.StorageService

internal class MandarinDictation(
    private val owner: FragmentActivity,
    private val emit: (String, String) -> Unit,
) {
    @Volatile private var stopped = false

    fun start() {
        owner.lifecycleScope.launch(worker) {
            try {
                val path = StorageService.sync(owner, "vosk-model-small-cn-0.22", "speech")
                if (stopped) return@launch
                Model(path).use { model ->
                    Recognizer(model, RATE.toFloat()).use { recognizer ->
                        if (!stopped) record(recognizer)
                    }
                }
            } catch (_: SecurityException) {
                post("error", "not-allowed")
            } catch (_: LinkageError) {
                post("error", "unsupported")
            } catch (_: Exception) {
                post("error", "failed")
            }
        }
    }

    fun stop() {
        stopped = true
    }

    private fun post(phase: String, text: String = "") {
        owner.runOnUiThread { emit(phase, text) }
    }

    @SuppressLint("MissingPermission")
    private fun record(recognizer: Recognizer) {
        val mono = AudioFormat.CHANNEL_IN_MONO
        val format = AudioFormat.ENCODING_PCM_16BIT
        val samples = ShortArray(RATE / 5)
        val bytes = maxOf(samples.size * 4, AudioRecord.getMinBufferSize(RATE, mono, format))
        val audio = AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, RATE, mono, format, bytes)
        val confirmed = StringBuilder()
        var preview = ""
        try {
            if (audio.state != AudioRecord.STATE_INITIALIZED) return post("error", "audio-capture")
            audio.startRecording()
            if (audio.recordingState != AudioRecord.RECORDSTATE_RECORDING) return post("error", "audio-capture")
            post("listening")
            while (!stopped) {
                val count = audio.read(samples, 0, samples.size)
                if (count <= 0) return post("error", "audio-capture")
                val partial = if (recognizer.acceptWaveForm(samples, count)) {
                    confirmed.append(words(recognizer.result, "text"))
                    ""
                } else words(recognizer.partialResult, "partial")
                val next = "$confirmed$partial"
                if (preview != next && next.isNotBlank()) {
                    preview = next
                    post("partial", next)
                }
            }
        } finally {
            audio.release()
        }
        confirmed.append(words(recognizer.finalResult, "text"))
        post("final", confirmed.toString())
    }

    private fun words(json: String, field: String) =
        JSONObject(json).optString(field).replace(WORD_SPACE, "")

    private companion object {
        const val RATE = 16000
        val worker = Dispatchers.IO.limitedParallelism(1)
        val WORD_SPACE = Regex("(?<=[\\u3400-\\u9fff]) +| +(?=[\\u3400-\\u9fff])")
    }
}
