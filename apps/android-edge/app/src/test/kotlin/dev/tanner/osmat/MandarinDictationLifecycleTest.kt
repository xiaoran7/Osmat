package dev.tanner.osmat

import android.content.ComponentCallbacks2
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class MandarinDictationLifecycleTest {

    private class FakeModel(val path: String, private val tracker: ModelTracker) : AutoCloseable {
        @Volatile var closed = false
            private set

        init {
            tracker.onCreated()
        }

        override fun close() {
            if (!closed) {
                closed = true
                tracker.onClosed()
            }
        }
    }

    private class ModelTracker {
        val created = AtomicInteger(0)
        val closed = AtomicInteger(0)
        val live = AtomicInteger(0)
        val peakLive = AtomicInteger(0)

        fun onCreated() {
            created.incrementAndGet()
            val current = live.incrementAndGet()
            peakLive.accumulateAndGet(current, ::maxOf)
        }

        fun onClosed() {
            closed.incrementAndGet()
            live.decrementAndGet()
        }
    }

    private class FakeScheduler {
        data class Entry(val id: Long, val delayMs: Long, val action: () -> Unit, var cancelled: Boolean = false)

        private var nextId = 1L
        val entries = mutableListOf<Entry>()

        fun schedule(delayMs: Long, action: () -> Unit): () -> Unit {
            val entry = Entry(nextId++, delayMs, action)
            entries += entry
            return { entry.cancelled = true }
        }

        fun runNextDue() {
            val entry = entries.firstOrNull { !it.cancelled } ?: return
            entry.cancelled = true
            entry.action()
        }

        fun activeCount(): Int = entries.count { !it.cancelled }
    }

    private class FakeAudioFocus : DictationAudioFocus {
        var requestCount = 0
        var abandonCount = 0
        var active = false
        private var onLoss: (() -> Unit)? = null

        override fun request(onLoss: () -> Unit): Boolean {
            requestCount++
            active = true
            this.onLoss = onLoss
            return true
        }

        override fun abandon() {
            if (active) {
                abandonCount++
                active = false
                onLoss = null
            }
        }

        fun triggerLoss() {
            onLoss?.invoke()
        }
    }

    private class ScriptedAudioSource(
        private val reads: List<Int>,
        private val startOk: Boolean = true,
        private val onReadIndex: ((Int) -> Unit)? = null,
    ) : MandarinAudioSource {
        var started = false
        var closed = false
        var totalSamplesRead = 0
        private var index = 0

        override fun start(): Boolean {
            started = true
            return startOk
        }

        override fun read(samples: ShortArray): Int {
            onReadIndex?.invoke(index)
            val next = if (index < reads.size) reads[index++] else 0
            if (next > 0) totalSamplesRead += next
            return next
        }

        override fun close() {
            closed = true
        }
    }

    private class ScriptedRecognizer(
        private val steps: List<Pair<Boolean, String>>,
        private val finalJson: String,
    ) : MandarinRecognizer {
        var closed = false
        var acceptCalls = 0
        private var lastResult = """{"text":""}"""
        private var lastPartial = """{"partial":""}"""

        override fun acceptWaveForm(samples: ShortArray, count: Int): Boolean {
            val step = steps.getOrNull(acceptCalls) ?: (false to """{"partial":""}""")
            acceptCalls++
            if (step.first) {
                lastResult = step.second
                lastPartial = """{"partial":""}"""
            } else {
                lastPartial = step.second
            }
            return step.first
        }

        override val result: String get() = lastResult
        override val partialResult: String get() = lastPartial
        override val finalResult: String get() = finalJson
        override fun close() {
            closed = true
        }
    }

    @Test
    fun firstVoskInitStreamsPartialsAndDeliversFinal() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val tracker = ModelTracker()
        val scheduler = FakeScheduler()
        val cache = VoskModelCache<FakeModel>(
            idleTimeoutMs = 60_000L,
            scheduleIdle = scheduler::schedule,
            closeAsync = { it.close() },
        )
        val events = mutableListOf<Pair<String, String>>()
        val recognizer = ScriptedRecognizer(
            steps = listOf(
                false to """{"partial":"你 好"}""",
                true to """{"text":"你 好 世 界"}""",
            ),
            finalJson = """{"text":"吗"}""",
        )
        var engine: MandarinDictationEngine<FakeModel>? = null
        val audioWithStop = ScriptedAudioSource(
            reads = listOf(3200, 3200),
            onReadIndex = { idx -> if (idx == 2) engine?.stop() },
        )
        engine = MandarinDictationEngine(
            scope = this,
            worker = dispatcher,
            modelCache = cache,
            syncModelPath = { "/models/vosk-cn" },
            loadModel = { FakeModel(it, tracker) },
            createRecognizer = { _, _ -> recognizer },
            createAudioSource = { audioWithStop },
            post = { phase, text -> events += phase to text },
        )

        engine.start()
        advanceUntilIdle()

        assertEquals(
            listOf(
                "listening" to "",
                "partial" to "你好",
                "partial" to "你好世界",
                "final" to "你好世界吗",
            ),
            events,
        )
        assertEquals(6400, audioWithStop.totalSamplesRead)
        assertTrue(audioWithStop.closed)
        assertTrue(recognizer.closed)
        assertEquals(1, tracker.created.get())
        assertEquals(1, tracker.peakLive.get())
        assertTrue(cache.hasCachedModel())
    }

    @Test
    fun audioReadPreemptionFlushesConfirmedAndFinalResultInsteadOfDiscarding() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val tracker = ModelTracker()
        val scheduler = FakeScheduler()
        val cache = VoskModelCache<FakeModel>(
            idleTimeoutMs = 60_000L,
            scheduleIdle = scheduler::schedule,
            closeAsync = { it.close() },
        )
        val events = mutableListOf<Pair<String, String>>()
        // Third read returns -3 (ERROR_INVALID_OPERATION) simulating incoming call preemption
        val audio = ScriptedAudioSource(reads = listOf(3200, 3200, -3))
        val recognizer = ScriptedRecognizer(
            steps = listOf(
                true to """{"text":"请 帮 我"}""",
                false to """{"partial":"查 看"}""",
            ),
            finalJson = """{"text":"查 看 日 志"}""",
        )
        val engine = MandarinDictationEngine(
            scope = this,
            worker = dispatcher,
            modelCache = cache,
            syncModelPath = { "/models/vosk-cn" },
            loadModel = { FakeModel(it, tracker) },
            createRecognizer = { _, _ -> recognizer },
            createAudioSource = { audio },
            post = { phase, text -> events += phase to text },
        )

        engine.start()
        advanceUntilIdle()

        assertEquals(
            listOf(
                "listening" to "",
                "partial" to "请帮我",
                "partial" to "请帮我查看",
                "final" to "请帮我查看日志",
            ),
            events,
        )
        assertTrue(audio.closed)
        assertTrue(recognizer.closed)
    }

    @Test
    fun audioReadPreemptionEmitsAudioCaptureOnlyWhenNoTextRecognized() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val tracker = ModelTracker()
        val scheduler = FakeScheduler()
        val cache = VoskModelCache<FakeModel>(
            idleTimeoutMs = 60_000L,
            scheduleIdle = scheduler::schedule,
            closeAsync = { it.close() },
        )
        val events = mutableListOf<Pair<String, String>>()
        val audio = ScriptedAudioSource(reads = listOf(0))
        val recognizer = ScriptedRecognizer(steps = emptyList(), finalJson = """{"text":""}""")
        val engine = MandarinDictationEngine(
            scope = this,
            worker = dispatcher,
            modelCache = cache,
            syncModelPath = { "/models/vosk-cn" },
            loadModel = { FakeModel(it, tracker) },
            createRecognizer = { _, _ -> recognizer },
            createAudioSource = { audio },
            post = { phase, text -> events += phase to text },
        )

        engine.start()
        advanceUntilIdle()

        assertEquals(
            listOf(
                "listening" to "",
                "error" to "audio-capture",
            ),
            events,
        )
        assertTrue(audio.closed)
        assertTrue(recognizer.closed)
    }

    @Test
    fun cancelDuringInitExitsBeforeRecognizerAndRetryReusesCachedModel() {
        val worker = Dispatchers.IO.limitedParallelism(1)
        val tracker = ModelTracker()
        val scheduler = FakeScheduler()
        val cache = VoskModelCache<FakeModel>(
            idleTimeoutMs = 60_000L,
            scheduleIdle = scheduler::schedule,
            closeAsync = { it.close() },
        )
        val recognizerAllocations = AtomicInteger(0)
        val syncEntered = CountDownLatch(1)
        val allowSyncFinish = CountDownLatch(1)
        val firstEvents = mutableListOf<Pair<String, String>>()
        val secondEvents = mutableListOf<Pair<String, String>>()
        val scope = kotlinx.coroutines.CoroutineScope(worker)

        // Session 1: cancelled while StorageService.sync is running -> never loads Model or Recognizer
        val firstEngine = MandarinDictationEngine(
            scope = scope,
            worker = worker,
            modelCache = cache,
            syncModelPath = {
                syncEntered.countDown()
                allowSyncFinish.await(2, TimeUnit.SECONDS)
                "/models/vosk-cn"
            },
            loadModel = { FakeModel(it, tracker) },
            createRecognizer = { _, _ ->
                recognizerAllocations.incrementAndGet()
                ScriptedRecognizer(emptyList(), """{"text":""}""")
            },
            createAudioSource = { ScriptedAudioSource(emptyList()) },
            post = { phase, text -> synchronized(firstEvents) { firstEvents += phase to text } },
        )
        val firstJob = firstEngine.start()
        assertTrue(syncEntered.await(2, TimeUnit.SECONDS))
        firstEngine.stop()
        allowSyncFinish.countDown()

        // Session 2: loads model once, then Session 3 reuses cached model
        var secondEngine: MandarinDictationEngine<FakeModel>? = null
        secondEngine = MandarinDictationEngine(
            scope = scope,
            worker = worker,
            modelCache = cache,
            syncModelPath = { "/models/vosk-cn" },
            loadModel = { FakeModel(it, tracker) },
            createRecognizer = { _, _ ->
                recognizerAllocations.incrementAndGet()
                ScriptedRecognizer(listOf(true to """{"text":"第 一 次"}"""), """{"text":""}""")
            },
            createAudioSource = {
                ScriptedAudioSource(reads = listOf(3200), onReadIndex = { idx -> if (idx == 1) secondEngine?.stop() })
            },
            post = { phase, text -> synchronized(secondEvents) { secondEvents += phase to text } },
        )
        val secondJob = secondEngine.start()

        val thirdEvents = mutableListOf<Pair<String, String>>()
        var thirdEngine: MandarinDictationEngine<FakeModel>? = null
        thirdEngine = MandarinDictationEngine(
            scope = scope,
            worker = worker,
            modelCache = cache,
            syncModelPath = { "/models/vosk-cn" },
            loadModel = { FakeModel(it, tracker) },
            createRecognizer = { _, _ ->
                recognizerAllocations.incrementAndGet()
                ScriptedRecognizer(listOf(true to """{"text":"复 用 模 型"}"""), """{"text":""}""")
            },
            createAudioSource = {
                ScriptedAudioSource(reads = listOf(3200), onReadIndex = { idx -> if (idx == 1) thirdEngine?.stop() })
            },
            post = { phase, text -> synchronized(thirdEvents) { thirdEvents += phase to text } },
        )
        val thirdJob = thirdEngine.start()

        kotlinx.coroutines.runBlocking {
            firstJob.join()
            secondJob.join()
            thirdJob.join()
        }

        assertEquals(listOf("final" to ""), firstEvents)
        assertEquals(listOf("listening" to "", "partial" to "第一次", "final" to "第一次"), secondEvents)
        assertEquals(listOf("listening" to "", "partial" to "复用模型", "final" to "复用模型"), thirdEvents)
        assertEquals(1, tracker.created.get(), "Model should be loaded once and reused by session 3")
        assertEquals(2, recognizerAllocations.get(), "Cancelled session 1 must not allocate Recognizer")
        assertEquals(1, tracker.peakLive.get())
    }

    @Test
    fun onPauseAndAudioFocusLossFlushGracefullyAndDeliverFinalOnce() {
        val audioFocus = FakeAudioFocus()
        val scheduler = FakeScheduler()
        val emitted = mutableListOf<Triple<String, String, String>>()
        var draft = "原有草稿："
        var insertCount = 0
        var stopCount = 0
        var sessionEmit: ((String, String) -> Unit)? = null

        val coordinator = MandarinDictationCoordinator(
            audioFocus = audioFocus,
            hasAudioPermission = { true },
            requestAudioPermission = {},
            startMandarin = { emit ->
                sessionEmit = emit
                object : MandarinSessionHandle {
                    override fun stop() {
                        stopCount++
                    }
                }
            },
            releaseCachedModel = {},
            schedule = scheduler::schedule,
            emitEvent = { id, phase, text ->
                emitted += Triple(id, phase, text)
                if (phase == "final" && text.isNotBlank()) {
                    draft += text
                    insertCount++
                }
            },
        )

        coordinator.start("req-1")
        assertEquals(1, audioFocus.requestCount)
        assertTrue(audioFocus.active)
        sessionEmit?.invoke("listening", "")
        sessionEmit?.invoke("partial", "来电前说完")

        // Both AudioFocus loss and onPause fire during an incoming call
        audioFocus.triggerLoss()
        coordinator.onPause()

        assertEquals("req-1", coordinator.requestId, "requestId must stay active during flush window")
        assertEquals(1, stopCount, "graceful flush should stop MandarinDictation once")
        assertEquals(1, scheduler.activeCount(), "bounded flush timer should be scheduled")

        // Flushed final arrives from worker, plus a duplicate late callback
        sessionEmit?.invoke("final", "来电前说完的话")
        sessionEmit?.invoke("final", "重复回调")

        assertNull(coordinator.requestId)
        assertFalse(audioFocus.active)
        assertEquals(1, audioFocus.abandonCount)
        assertEquals(1, insertCount, "confirmed transcript must insert into original draft once")
        assertEquals("原有草稿：来电前说完的话", draft)
        assertEquals(
            listOf(
                Triple("req-1", "listening", ""),
                Triple("req-1", "partial", "来电前说完"),
                Triple("req-1", "final", "来电前说完的话"),
            ),
            emitted,
        )
    }

    @Test
    fun flushTimeoutWithNoTranscriptCompletesWithAbortedAndReleasesResources() {
        val audioFocus = FakeAudioFocus()
        val scheduler = FakeScheduler()
        val emitted = mutableListOf<Triple<String, String, String>>()
        var stopCalls = 0
        var sessionEmit: ((String, String) -> Unit)? = null

        val coordinator = MandarinDictationCoordinator(
            audioFocus = audioFocus,
            hasAudioPermission = { true },
            requestAudioPermission = {},
            startMandarin = { emit ->
                sessionEmit = emit
                object : MandarinSessionHandle {
                    override fun stop() {
                        stopCalls++
                    }
                }
            },
            releaseCachedModel = {},
            schedule = scheduler::schedule,
            emitEvent = { id, phase, text -> emitted += Triple(id, phase, text) },
        )

        coordinator.start("req-timeout")
        sessionEmit?.invoke("listening", "")
        coordinator.onPause()

        // Flush window expires before worker responds
        scheduler.runNextDue()

        assertNull(coordinator.requestId)
        assertFalse(audioFocus.active)
        assertEquals(1, audioFocus.abandonCount)
        assertEquals(
            listOf(
                Triple("req-timeout", "listening", ""),
                Triple("req-timeout", "error", "aborted"),
            ),
            emitted,
        )
        // Late final after timeout is ignored
        sessionEmit?.invoke("final", "超时后的文本")
        assertEquals(2, emitted.size)
        assertTrue(stopCalls >= 1)
    }

    @Test
    fun microphonePermissionDenialEmitsNotAllowedOnceAndLeavesDraftUntouched() {
        val audioFocus = FakeAudioFocus()
        val scheduler = FakeScheduler()
        val emitted = mutableListOf<Triple<String, String, String>>()
        var permissionRequested = 0
        var mandarinStarted = 0
        var draft = "保留原草稿"

        val coordinator = MandarinDictationCoordinator(
            audioFocus = audioFocus,
            hasAudioPermission = { false },
            requestAudioPermission = { permissionRequested++ },
            startMandarin = {
                mandarinStarted++
                object : MandarinSessionHandle { override fun stop() {} }
            },
            releaseCachedModel = {},
            schedule = scheduler::schedule,
            emitEvent = { id, phase, text ->
                emitted += Triple(id, phase, text)
                if (phase == "final") draft += text
            },
        )

        coordinator.start("req-perm")
        assertEquals(1, permissionRequested)
        assertTrue(coordinator.pendingPermission)

        coordinator.onPermissionResult(granted = false)
        coordinator.onPermissionResult(granted = false)

        assertEquals(0, mandarinStarted)
        assertEquals(0, audioFocus.requestCount)
        assertNull(coordinator.requestId)
        assertFalse(coordinator.pendingPermission)
        assertEquals("保留原草稿", draft)
        assertEquals(listOf(Triple("req-perm", "error", "not-allowed")), emitted)
    }

    @Test
    fun boundedModelCacheReleasesOnIdleTimeoutOnStopOnDestroyAndTrimMemory() {
        val tracker = ModelTracker()
        val scheduler = FakeScheduler()
        val cache = VoskModelCache<FakeModel>(
            idleTimeoutMs = 60_000L,
            scheduleIdle = scheduler::schedule,
            closeAsync = { it.close() },
        )

        // 1. Idle timeout release
        val m1 = cache.acquire("/models/vosk-cn") { FakeModel(it, tracker) }
        cache.release(m1)
        assertTrue(cache.hasCachedModel())
        assertEquals(0, tracker.closed.get())
        scheduler.runNextDue()
        assertFalse(cache.hasCachedModel())
        assertTrue(m1.closed)
        assertEquals(1, tracker.closed.get())
        assertEquals(0, tracker.live.get())

        // 2. Evict while active (e.g. onStop / onTrimMemory during flush) defers close until release
        val m2 = cache.acquire("/models/vosk-cn") { FakeModel(it, tracker) }
        val coordinator = MandarinDictationCoordinator(
            audioFocus = FakeAudioFocus(),
            hasAudioPermission = { true },
            requestAudioPermission = {},
            startMandarin = { object : MandarinSessionHandle { override fun stop() {} } },
            releaseCachedModel = { cache.evict() },
            schedule = scheduler::schedule,
            emitEvent = { _, _, _ -> },
        )
        coordinator.onStop()
        assertFalse(m2.closed, "Model must not close while active Recognizer still borrows it")
        cache.release(m2)
        assertTrue(m2.closed, "Deferred eviction must close Model deterministically on release")
        assertFalse(cache.hasCachedModel())
        assertEquals(0, tracker.live.get())

        // 3. onTrimMemory(TRIM_MEMORY_RUNNING_LOW) and onDestroy release idle cached model immediately
        val m3 = cache.acquire("/models/vosk-cn") { FakeModel(it, tracker) }
        cache.release(m3)
        @Suppress("DEPRECATION")
        coordinator.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW)
        assertTrue(m3.closed)
        assertEquals(0, tracker.live.get())

        val m4 = cache.acquire("/models/vosk-cn") { FakeModel(it, tracker) }
        cache.release(m4)
        coordinator.onDestroy()
        assertTrue(m4.closed)
        assertEquals(0, tracker.live.get())
        assertEquals(1, tracker.peakLive.get(), "Peak live Vosk models must remain strictly bounded at 1")
    }

    @Test
    fun measuresColdVsWarmFirstWordLatencySampleCountAndResourceRelease() {
        val worker = Dispatchers.IO.limitedParallelism(1)
        val scope = kotlinx.coroutines.CoroutineScope(worker)
        val tracker = ModelTracker()
        val scheduler = FakeScheduler()
        val cache = VoskModelCache<FakeModel>(
            idleTimeoutMs = 60_000L,
            scheduleIdle = scheduler::schedule,
            closeAsync = { it.close() },
        )
        val simulatedModelLoadMs = 80L

        fun runSession(): Triple<Long, Int, Boolean> {
            val startedNs = System.nanoTime()
            var firstWordMs = -1L
            var audioClosed = false
            var samplesRead = 0
            var engine: MandarinDictationEngine<FakeModel>? = null
            val audio = ScriptedAudioSource(
                reads = listOf(3200, 3200, -1),
                onReadIndex = { idx -> if (idx == 2) engine?.stop() },
            )
            val recognizer = ScriptedRecognizer(
                steps = listOf(
                    false to """{"partial":"测 试"}""",
                    true to """{"text":"测 试 延 迟"}""",
                ),
                finalJson = """{"text":""}""",
            )
            engine = MandarinDictationEngine(
                scope = scope,
                worker = worker,
                modelCache = cache,
                syncModelPath = { "/models/vosk-cn" },
                loadModel = {
                    Thread.sleep(simulatedModelLoadMs)
                    FakeModel(it, tracker)
                },
                createRecognizer = { _, _ -> recognizer },
                createAudioSource = { audio },
                post = { phase, text ->
                    if (phase == "partial" && firstWordMs < 0L && text.isNotBlank()) {
                        firstWordMs = (System.nanoTime() - startedNs) / 1_000_000L
                    }
                },
            )
            kotlinx.coroutines.runBlocking { engine.start().join() }
            audioClosed = audio.closed && recognizer.closed
            samplesRead = audio.totalSamplesRead
            return Triple(firstWordMs, samplesRead, audioClosed)
        }

        val (coldFirstWordMs, coldSamples, coldReleased) = runSession()
        val (warmFirstWordMs, warmSamples, warmReleased) = runSession()
        cache.evict()

        println(
            "METRICS coldFirstWordMs=$coldFirstWordMs warmFirstWordMs=$warmFirstWordMs " +
                "coldSamples=$coldSamples warmSamples=$warmSamples " +
                "modelsCreated=${tracker.created.get()} peakLiveModels=${tracker.peakLive.get()} " +
                "modelsClosed=${tracker.closed.get()} liveAfterEvict=${tracker.live.get()}",
        )

        assertTrue(coldFirstWordMs >= simulatedModelLoadMs - 10L)
        assertTrue(warmFirstWordMs < coldFirstWordMs, "Warm cached reuse ($warmFirstWordMs ms) must beat cold load ($coldFirstWordMs ms)")
        assertEquals(6400, coldSamples)
        assertEquals(6400, warmSamples)
        assertTrue(coldReleased && warmReleased)
        assertEquals(1, tracker.created.get())
        assertEquals(1, tracker.peakLive.get())
        assertEquals(1, tracker.closed.get())
        assertEquals(0, tracker.live.get())
    }
}
