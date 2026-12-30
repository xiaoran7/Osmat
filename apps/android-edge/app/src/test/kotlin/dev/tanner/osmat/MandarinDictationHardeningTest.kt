package dev.tanner.osmat

import android.media.AudioManager
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class MandarinDictationHardeningTest {

    private class FakeModel(private val tracker: ModelTracker) : AutoCloseable {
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

        fun onCreated() {
            created.incrementAndGet()
            live.incrementAndGet()
        }

        fun onClosed() {
            closed.incrementAndGet()
            live.decrementAndGet()
        }
    }

    private class FakeScheduler {
        data class Entry(val delayMs: Long, val action: () -> Unit, var cancelled: Boolean = false)

        val entries = mutableListOf<Entry>()

        fun schedule(delayMs: Long, action: () -> Unit): () -> Unit {
            val entry = Entry(delayMs, action)
            entries += entry
            return { entry.cancelled = true }
        }

        fun activeEntries(): List<Entry> = entries.filter { !it.cancelled }

        fun runNextDue() {
            val entry = entries.firstOrNull { !it.cancelled } ?: return
            entry.cancelled = true
            entry.action()
        }
    }

    private class FakeAudioFocus(var grantFocus: Boolean = true) : DictationAudioFocus {
        var abandonCount = 0
        var active = false
        private var onLoss: (() -> Unit)? = null

        override fun request(onLoss: () -> Unit): Boolean {
            if (!grantFocus) {
                active = false
                this.onLoss = null
                return false
            }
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

        fun dispatchFocusChange(change: Int) {
            if (shouldFlushOnAudioFocusChange(change)) {
                onLoss?.invoke()
            }
        }
    }

    @Test
    fun inFlightPartialAndListeningDuringOnPauseFlushKeepWatchdogArmedAndAbandonAudioFocus() {
        val audioFocus = FakeAudioFocus()
        val scheduler = FakeScheduler()
        val emitted = mutableListOf<Triple<String, String, String>>()
        var sessionEmit: ((String, String) -> Unit)? = null

        val coordinator = MandarinDictationCoordinator(
            audioFocus = audioFocus,
            hasAudioPermission = { true },
            requestAudioPermission = {},
            startMandarin = { emit ->
                sessionEmit = emit
                object : MandarinSessionHandle { override fun stop() {} }
            },
            releaseCachedModel = {},
            schedule = scheduler::schedule,
            emitEvent = { id, phase, text -> emitted += Triple(id, phase, text) },
        )

        coordinator.start("req-pause")
        sessionEmit?.invoke("listening", "")
        assertEquals(0, scheduler.activeEntries().size, "init timer must clear on listening before flush")

        coordinator.onPause()
        assertEquals(listOf(MandarinDictationCoordinator.FLUSH_TIMEOUT_MS), scheduler.activeEntries().map { it.delayMs })

        // In-flight callbacks from worker thread must not disarm the flush watchdog
        sessionEmit?.invoke("partial", "来电前在途片段")
        sessionEmit?.invoke("listening", "")

        assertEquals(1, scheduler.activeEntries().size, "flush watchdog must remain armed after in-flight partial/listening")
        assertEquals(MandarinDictationCoordinator.FLUSH_TIMEOUT_MS, scheduler.activeEntries().single().delayMs)
        assertEquals("req-pause", coordinator.requestId)
        assertTrue(audioFocus.active)

        // Watchdog expires -> emits aborted and abandons audio focus
        scheduler.runNextDue()

        assertNull(coordinator.requestId)
        assertFalse(audioFocus.active)
        assertEquals(1, audioFocus.abandonCount)
        assertEquals(
            listOf(
                Triple("req-pause", "listening", ""),
                Triple("req-pause", "error", "aborted"),
            ),
            emitted,
        )
    }

    @Test
    fun inFlightPartialDuringAudioFocusLossAndManualFinishKeepFlushWatchdogArmed() {
        for (trigger in listOf("audio-focus-loss", "manual-finish")) {
            val audioFocus = FakeAudioFocus()
            val scheduler = FakeScheduler()
            val emitted = mutableListOf<Triple<String, String, String>>()
            var sessionEmit: ((String, String) -> Unit)? = null

            val coordinator = MandarinDictationCoordinator(
                audioFocus = audioFocus,
                hasAudioPermission = { true },
                requestAudioPermission = {},
                startMandarin = { emit ->
                    sessionEmit = emit
                    object : MandarinSessionHandle { override fun stop() {} }
                },
                releaseCachedModel = {},
                schedule = scheduler::schedule,
                emitEvent = { id, phase, text -> emitted += Triple(id, phase, text) },
            )

            coordinator.start("req-$trigger")
            sessionEmit?.invoke("listening", "")

            if (trigger == "audio-focus-loss") {
                audioFocus.triggerLoss()
            } else {
                coordinator.finish("req-$trigger", discard = false)
            }

            sessionEmit?.invoke("partial", "在途文本")
            sessionEmit?.invoke("listening", "")

            assertEquals(1, scheduler.activeEntries().size, "flush timer must stay active for $trigger")
            assertEquals(MandarinDictationCoordinator.FLUSH_TIMEOUT_MS, scheduler.activeEntries().single().delayMs)

            scheduler.runNextDue()

            assertNull(coordinator.requestId)
            assertFalse(audioFocus.active)
            assertEquals(1, audioFocus.abandonCount)
            assertEquals(Triple("req-$trigger", "error", "aborted"), emitted.last())
        }
    }

    @Test
    fun initTimeoutStillClearsBeforeFlushAndFinalClearsFlushWatchdog() {
        val audioFocus = FakeAudioFocus()
        val scheduler = FakeScheduler()
        val emitted = mutableListOf<Triple<String, String, String>>()
        var sessionEmit: ((String, String) -> Unit)? = null

        val coordinator = MandarinDictationCoordinator(
            audioFocus = audioFocus,
            hasAudioPermission = { true },
            requestAudioPermission = {},
            startMandarin = { emit ->
                sessionEmit = emit
                object : MandarinSessionHandle { override fun stop() {} }
            },
            releaseCachedModel = {},
            schedule = scheduler::schedule,
            emitEvent = { id, phase, text -> emitted += Triple(id, phase, text) },
        )

        coordinator.start("req-final")
        assertEquals(listOf(MandarinDictationCoordinator.INIT_TIMEOUT_MS), scheduler.activeEntries().map { it.delayMs })

        sessionEmit?.invoke("listening", "")
        assertEquals(0, scheduler.activeEntries().size)

        coordinator.finish("req-final", discard = false)
        sessionEmit?.invoke("partial", "收尾中")
        assertEquals(1, scheduler.activeEntries().size)

        sessionEmit?.invoke("final", "完整转写")
        assertEquals(0, scheduler.activeEntries().size, "final must clear flush watchdog")
        assertFalse(audioFocus.active)
        assertEquals(1, audioFocus.abandonCount)
        assertEquals(
            listOf(
                Triple("req-final", "listening", ""),
                Triple("req-final", "final", "完整转写"),
            ),
            emitted,
        )
    }

    @Test
    fun evictDuringColdModelLoadClosesModelImmediatelyOnRelease() {
        val tracker = ModelTracker()
        val scheduler = FakeScheduler()
        val cache = VoskModelCache<FakeModel>(
            idleTimeoutMs = 60_000L,
            scheduleIdle = scheduler::schedule,
            closeAsync = { it.close() },
        )
        val loadEntered = CountDownLatch(1)
        val allowLoadFinish = CountDownLatch(1)
        val executor = Executors.newSingleThreadExecutor()
        try {
            val future = executor.submit<FakeModel> {
                cache.acquire("/models/vosk-cn") {
                    loadEntered.countDown()
                    assertTrue(allowLoadFinish.await(5, TimeUnit.SECONDS))
                    FakeModel(tracker)
                }
            }

            assertTrue(loadEntered.await(5, TimeUnit.SECONDS), "loader(path) should have started")
            // Evict arrives while loader(path) is blocked outside cache lock
            cache.evict()
            allowLoadFinish.countDown()

            val loaded = future.get(5, TimeUnit.SECONDS)
            assertFalse(loaded.closed, "model must stay open while borrowed by active session")
            assertEquals(1, tracker.live.get())

            cache.release(loaded)

            assertTrue(loaded.closed, "evict() during cold load must close model immediately on release")
            assertFalse(cache.hasCachedModel())
            assertEquals(0, tracker.live.get())
            assertEquals(1, tracker.closed.get())
            assertEquals(0, scheduler.activeEntries().size, "must not schedule 60s idle retention after intervening evict()")
        } finally {
            executor.shutdownNow()
        }
    }

    @Test
    fun permanentAudioPermissionDenialRoutesToAppSettingsAndRecoversAfterGrant() {
        var granted = false
        var rationale = false
        var asked = false
        var permanentlyDenied = false
        var runtimeLaunchCount = 0
        var settingsOpenCount = 0

        val gate = AudioPermissionGate(
            hasPermission = { granted },
            shouldShowRationale = { rationale },
            readAsked = { asked },
            writeAsked = { asked = it },
            readPermanentlyDenied = { permanentlyDenied },
            writePermanentlyDenied = { permanentlyDenied = it },
            launchRuntimeRequest = { runtimeLaunchCount++ },
            openAppSettings = {
                settingsOpenCount++
                true
            },
        )

        // Tap 1: fresh install -> launches runtime dialog
        assertEquals(AudioPermissionAction.REQUEST_RUNTIME, gate.requestOrProceed())
        assertEquals(1, runtimeLaunchCount)
        assertEquals(0, settingsOpenCount)
        assertTrue(asked)
        assertFalse(permanentlyDenied)

        // 1st denial on Android 11+: rationale becomes true -> not permanently denied yet
        rationale = true
        gate.onPermissionResult(granted = false)
        assertFalse(permanentlyDenied)

        // Tap 2: launches runtime dialog a second time
        assertEquals(AudioPermissionAction.REQUEST_RUNTIME, gate.requestOrProceed())
        assertEquals(2, runtimeLaunchCount)
        assertEquals(0, settingsOpenCount)

        // 2nd denial on Android 11+: rationale becomes false -> marked permanently denied
        rationale = false
        gate.onPermissionResult(granted = false)
        assertTrue(permanentlyDenied)

        // Tap 3: permanently denied -> opens App Settings instead of re-launching dead runtime dialog
        assertEquals(AudioPermissionAction.OPEN_SETTINGS, gate.requestOrProceed())
        assertEquals(2, runtimeLaunchCount)
        assertEquals(1, settingsOpenCount)

        // User grants RECORD_AUDIO in App Settings and taps dictation again -> recovers and clears flags
        granted = true
        assertEquals(AudioPermissionAction.GRANTED, gate.requestOrProceed())
        assertFalse(permanentlyDenied)
        assertFalse(asked)
        assertEquals(2, runtimeLaunchCount)
        assertEquals(1, settingsOpenCount)
    }

    @Test
    fun shouldFlushOnAudioFocusChangeMatchesOnlyFullAndTransientLoss() {
        assertTrue(shouldFlushOnAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS))
        assertTrue(shouldFlushOnAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT))
        assertFalse(shouldFlushOnAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK))
        assertFalse(shouldFlushOnAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN))
        assertFalse(shouldFlushOnAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT))
        assertFalse(shouldFlushOnAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK))
        assertFalse(shouldFlushOnAudioFocusChange(AudioManager.AUDIOFOCUS_NONE))
        assertFalse(shouldFlushOnAudioFocusChange(999))
        assertFalse(shouldFlushOnAudioFocusChange(-999))
    }

    @Test
    fun duckingFocusChangeDoesNotAbortWhileFullAndTransientLossFlushToAbortedOnEmpty() {
        for (lossCode in listOf(AudioManager.AUDIOFOCUS_LOSS, AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)) {
            val audioFocus = FakeAudioFocus()
            val scheduler = FakeScheduler()
            val emitted = mutableListOf<Triple<String, String, String>>()
            var sessionEmit: ((String, String) -> Unit)? = null
            var stopCalls = 0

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

            coordinator.start("req-focus-$lossCode")
            sessionEmit?.invoke("listening", "")

            // Notification chime / navigation ducking must not stop or abort dictation
            audioFocus.dispatchFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)
            assertEquals(0, stopCalls, "ducking must not call stop()")
            assertEquals(0, scheduler.activeEntries().size, "ducking must not arm flush timer")
            assertEquals("req-focus-$lossCode", coordinator.requestId)
            assertTrue(coordinator.isMandarinActive)
            assertTrue(audioFocus.active)
            assertEquals(listOf(Triple("req-focus-$lossCode", "listening", "")), emitted)

            // Full or transient focus loss must flush and emit aborted when no speech was decoded
            audioFocus.dispatchFocusChange(lossCode)
            assertEquals(1, stopCalls, "focus loss $lossCode must trigger flush stop()")
            assertEquals(listOf(MandarinDictationCoordinator.FLUSH_TIMEOUT_MS), scheduler.activeEntries().map { it.delayMs })

            sessionEmit?.invoke("final", "")

            assertNull(coordinator.requestId)
            assertFalse(coordinator.isMandarinActive)
            assertFalse(audioFocus.active)
            assertEquals(1, audioFocus.abandonCount)
            assertEquals(0, scheduler.activeEntries().size)
            assertEquals(
                listOf(
                    Triple("req-focus-$lossCode", "listening", ""),
                    Triple("req-focus-$lossCode", "error", "aborted"),
                ),
                emitted,
            )
        }
    }

    @Test
    fun deniedAudioFocusFailsFastWithBusyAndRecoversOnRetry() {
        val audioFocus = FakeAudioFocus(grantFocus = false)
        val scheduler = FakeScheduler()
        val emitted = mutableListOf<Triple<String, String, String>>()
        var startMandarinCalls = 0
        var sessionEmit: ((String, String) -> Unit)? = null

        val coordinator = MandarinDictationCoordinator(
            audioFocus = audioFocus,
            hasAudioPermission = { true },
            requestAudioPermission = {},
            startMandarin = { emit ->
                startMandarinCalls++
                sessionEmit = emit
                object : MandarinSessionHandle { override fun stop() {} }
            },
            releaseCachedModel = {},
            schedule = scheduler::schedule,
            emitEvent = { id, phase, text -> emitted += Triple(id, phase, text) },
        )

        // Focus denied (e.g., active phone/VoIP call) -> immediate busy error, no Vosk startup, no timers
        coordinator.start("req-busy")

        assertNull(coordinator.requestId)
        assertFalse(coordinator.isMandarinActive)
        assertEquals(0, startMandarinCalls, "startMandarin must not be called when audio focus is denied")
        assertEquals(0, scheduler.entries.size, "no init timer should be scheduled when audio focus is denied")
        assertEquals(0, scheduler.activeEntries().size)
        assertFalse(audioFocus.active)
        assertEquals(0, audioFocus.abandonCount)
        assertEquals(listOf(Triple("req-busy", "error", "busy")), emitted)

        // Once the call ends and audio focus is granted, the next start succeeds cleanly
        audioFocus.grantFocus = true
        coordinator.start("req-retry")

        assertEquals("req-retry", coordinator.requestId)
        assertTrue(coordinator.isMandarinActive)
        assertEquals(1, startMandarinCalls)
        assertTrue(audioFocus.active)
        assertEquals(listOf(MandarinDictationCoordinator.INIT_TIMEOUT_MS), scheduler.activeEntries().map { it.delayMs })

        sessionEmit?.invoke("listening", "")
        assertEquals(0, scheduler.activeEntries().size)

        coordinator.finish("req-retry", discard = false)
        sessionEmit?.invoke("final", "通话结束后恢复听写")

        assertNull(coordinator.requestId)
        assertFalse(coordinator.isMandarinActive)
        assertFalse(audioFocus.active)
        assertEquals(1, audioFocus.abandonCount)
        assertEquals(0, scheduler.activeEntries().size)
        assertEquals(
            listOf(
                Triple("req-busy", "error", "busy"),
                Triple("req-retry", "listening", ""),
                Triple("req-retry", "final", "通话结束后恢复听写"),
            ),
            emitted,
        )
    }
}
