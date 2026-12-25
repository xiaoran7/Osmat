package dev.tanner.osmat

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.GlobalScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.vosk.Model
import org.vosk.Recognizer
import org.vosk.android.StorageService

internal interface MandarinAudioSource : AutoCloseable {
    fun start(): Boolean
    fun read(samples: ShortArray): Int
}

internal interface MandarinRecognizer : AutoCloseable {
    fun acceptWaveForm(samples: ShortArray, count: Int): Boolean
    val result: String
    val partialResult: String
    val finalResult: String
}

internal class VoskModelCache<T : AutoCloseable>(
    private val idleTimeoutMs: Long = IDLE_RELEASE_MS,
    private val scheduleIdle: (delayMs: Long, action: () -> Unit) -> (() -> Unit),
    private val closeAsync: (T) -> Unit,
) {
    private val lock = Any()
    private var cachedPath: String? = null
    private var cachedModel: T? = null
    private var inUse = false
    private var evictWhenIdle = false
    private var cancelIdle: (() -> Unit)? = null
    private var generation = 0L

    fun acquire(path: String, loader: (String) -> T): T {
        val stale: T?
        val acquireGen: Long
        synchronized(lock) {
            cancelIdle?.invoke()
            cancelIdle = null
            acquireGen = ++generation
            val existing = cachedModel
            if (existing != null && cachedPath == path) {
                inUse = true
                evictWhenIdle = false
                return existing
            }
            stale = if (!inUse) existing else null
            if (!inUse) {
                cachedModel = null
                cachedPath = null
            }
        }
        stale?.let { runCatching { it.close() } }
        val loaded = loader(path)
        synchronized(lock) {
            cachedModel = loaded
            cachedPath = path
            inUse = true
            evictWhenIdle = (generation != acquireGen)
        }
        return loaded
    }

    fun release(model: T) {
        var toClose: T? = null
        var idleGen = 0L
        var shouldScheduleIdle = false
        synchronized(lock) {
            inUse = false
            if (evictWhenIdle || cachedModel !== model) {
                if (cachedModel === model) {
                    cachedModel = null
                    cachedPath = null
                }
                evictWhenIdle = false
                cancelIdle?.invoke()
                cancelIdle = null
                toClose = model
            } else if (idleTimeoutMs > 0L) {
                idleGen = ++generation
                shouldScheduleIdle = true
            }
        }
        toClose?.let { runCatching { it.close() } }
        if (shouldScheduleIdle) {
            val cancel = scheduleIdle(idleTimeoutMs) { evictIfGeneration(idleGen) }
            synchronized(lock) {
                if (generation == idleGen && !inUse && cachedModel != null) {
                    cancelIdle = cancel
                } else {
                    cancel()
                }
            }
        }
    }

    fun evict() {
        val toClose: T?
        synchronized(lock) {
            cancelIdle?.invoke()
            cancelIdle = null
            generation++
            if (inUse) {
                evictWhenIdle = true
                return
            }
            toClose = cachedModel
            cachedModel = null
            cachedPath = null
            evictWhenIdle = false
        }
        toClose?.let(closeAsync)
    }

    fun hasCachedModel(): Boolean = synchronized(lock) { cachedModel != null }

    private fun evictIfGeneration(expectedGen: Long) {
        val toClose: T?
        synchronized(lock) {
            if (generation != expectedGen || inUse) return
            cancelIdle = null
            toClose = cachedModel
            cachedModel = null
            cachedPath = null
            evictWhenIdle = false
        }
        toClose?.let(closeAsync)
    }

    companion object {
        const val IDLE_RELEASE_MS = 60_000L
    }
}

internal class MandarinDictationEngine<M : AutoCloseable>(
    private val scope: CoroutineScope,
    private val worker: CoroutineDispatcher,
    private val modelCache: VoskModelCache<M>,
    private val syncModelPath: () -> String,
    private val loadModel: (String) -> M,
    private val createRecognizer: (M, Float) -> MandarinRecognizer,
    private val createAudioSource: (Int) -> MandarinAudioSource,
    private val post: (String, String) -> Unit,
    private val sampleChunkSize: Int = RATE / 5,
) {
    @Volatile private var stopped = false

    fun start(): Job = scope.launch(worker) {
        try {
            if (stopped) {
                post("final", "")
                return@launch
            }
            val path = syncModelPath()
            if (stopped) {
                post("final", "")
                return@launch
            }
            val model = modelCache.acquire(path, loadModel)
            try {
                if (stopped) {
                    post("final", "")
                    return@launch
                }
                createRecognizer(model, RATE.toFloat()).use { recognizer ->
                    if (stopped) {
                        post("final", "")
                        return@launch
                    }
                    record(recognizer)
                }
            } finally {
                modelCache.release(model)
            }
        } catch (_: SecurityException) {
            post("error", "not-allowed")
        } catch (_: LinkageError) {
            post("error", "unsupported")
        } catch (_: Exception) {
            post("error", "failed")
        }
    }

    fun stop() {
        stopped = true
    }

    private fun record(recognizer: MandarinRecognizer) {
        val samples = ShortArray(sampleChunkSize)
        val confirmed = StringBuilder()
        var preview = ""
        var audioInterrupted = false
        val audio = createAudioSource(samples.size)
        try {
            if (!audio.start()) {
                post("error", "audio-capture")
                return
            }
            post("listening", "")
            while (!stopped) {
                val count = audio.read(samples)
                if (count <= 0) {
                    audioInterrupted = true
                    break
                }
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
            runCatching { audio.close() }
        }
        confirmed.append(words(recognizer.finalResult, "text"))
        val finalText = confirmed.toString()
        if (finalText.isNotBlank()) {
            post("final", finalText)
        } else if (audioInterrupted) {
            post("error", "audio-capture")
        } else {
            post("final", "")
        }
    }

    companion object {
        const val RATE = 16000
        private val WORD_SPACE = Regex("(?<=[\\u3400-\\u9fff]) +| +(?=[\\u3400-\\u9fff])")

        internal fun words(json: String, field: String): String = runCatching {
            Json.parseToJsonElement(json).jsonObject[field]?.jsonPrimitive?.contentOrNull.orEmpty()
                .replace(WORD_SPACE, "")
        }.getOrDefault("")
    }
}

internal class MandarinDictation(
    private val owner: FragmentActivity,
    private val emit: (String, String) -> Unit,
) {
    private val engine = MandarinDictationEngine(
        scope = owner.lifecycleScope,
        worker = worker,
        modelCache = sharedModelCache,
        syncModelPath = { StorageService.sync(owner, MODEL_NAME, "speech") },
        loadModel = { path -> Model(path) },
        createRecognizer = { model, rate -> VoskRecognizerAdapter(Recognizer(model, rate)) },
        createAudioSource = { chunkSize -> AndroidAudioSource(chunkSize) },
        post = { phase, text -> owner.runOnUiThread { emit(phase, text) } },
    )

    fun start() {
        engine.start()
    }

    fun stop() {
        engine.stop()
    }

    private class VoskRecognizerAdapter(
        private val delegate: Recognizer,
    ) : MandarinRecognizer {
        override fun acceptWaveForm(samples: ShortArray, count: Int): Boolean =
            delegate.acceptWaveForm(samples, count)

        override val result: String get() = delegate.result
        override val partialResult: String get() = delegate.partialResult
        override val finalResult: String get() = delegate.finalResult
        override fun close() = delegate.close()
    }

    private class AndroidAudioSource(
        chunkSize: Int,
    ) : MandarinAudioSource {
        private val audio: AudioRecord = createRecord(chunkSize)

        @SuppressLint("MissingPermission")
        private fun createRecord(chunkSize: Int): AudioRecord {
            val mono = AudioFormat.CHANNEL_IN_MONO
            val format = AudioFormat.ENCODING_PCM_16BIT
            val bytes = maxOf(chunkSize * 4, AudioRecord.getMinBufferSize(MandarinDictationEngine.RATE, mono, format))
            return AudioRecord(
                MediaRecorder.AudioSource.VOICE_RECOGNITION,
                MandarinDictationEngine.RATE,
                mono,
                format,
                bytes,
            )
        }

        override fun start(): Boolean {
            if (audio.state != AudioRecord.STATE_INITIALIZED) return false
            audio.startRecording()
            return audio.recordingState == AudioRecord.RECORDSTATE_RECORDING
        }

        override fun read(samples: ShortArray): Int = audio.read(samples, 0, samples.size)

        override fun close() {
            runCatching {
                if (audio.recordingState == AudioRecord.RECORDSTATE_RECORDING) audio.stop()
            }
            audio.release()
        }
    }

    companion object {
        private const val MODEL_NAME = "vosk-model-small-cn-0.22"
        private val worker = Dispatchers.IO.limitedParallelism(1)

        @OptIn(kotlinx.coroutines.DelicateCoroutinesApi::class)
        private val sharedModelCache = VoskModelCache<Model>(
            idleTimeoutMs = VoskModelCache.IDLE_RELEASE_MS,
            scheduleIdle = { delayMs, action ->
                val job = GlobalScope.launch(worker) {
                    delay(delayMs)
                    action()
                }
                val cancel: () -> Unit = { job.cancel() }
                cancel
            },
            closeAsync = { model ->
                GlobalScope.launch(worker) { runCatching { model.close() } }
            },
        )

        fun releaseCachedModel() {
            sharedModelCache.evict()
        }
    }
}
