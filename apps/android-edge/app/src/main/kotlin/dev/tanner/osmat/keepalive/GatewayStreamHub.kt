package dev.tanner.osmat.keepalive

import java.nio.charset.StandardCharsets
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.atomic.AtomicLong

typealias StreamFrame = GatewayStreamHub.StreamFrame

/**
 * Thread-safe, reference-counted cursor ring buffer backing `/v1/events?after=<seq>`.
 * Allows WebView clients waking from Android screen-off freeze to catch up missed frames
 * in `< 20ms` without re-running active native turns.
 *
 * Author: Tanner
 */
class GatewayStreamHub(
    private val maxRingCapacity: Int = DEFAULT_RING_CAPACITY,
) {
    init {
        require(maxRingCapacity > 0) { "maxRingCapacity must be positive" }
    }

    data class StreamFrame(
        val seq: Long,
        val type: String,
        val payloadJson: String,
        val timestampMs: Long = System.currentTimeMillis(),
    ) {
        val sseWireBytes: ByteArray by lazy(LazyThreadSafetyMode.PUBLICATION) {
            toSseWire().toByteArray(StandardCharsets.UTF_8)
        }

        fun toSseWire(): String = buildString(payloadJson.length + 48) {
            val cleanType = type.replace("\r", "").replace("\n", "")
            append("id: ").append(seq).append('\n')
            append("event: ").append(cleanType).append('\n')
            if ('\n' !in payloadJson && '\r' !in payloadJson) {
                append("data: ").append(payloadJson).append("\n\n")
            } else {
                for (line in payloadJson.split(SSE_LINE_SPLIT_REGEX)) {
                    append("data: ").append(line).append('\n')
                }
                append('\n')
            }
        }
    }

    data class ReplaySnapshot(
        val effectiveAfterSeq: Long,
        val frames: List<StreamFrame>,
        val cursorReset: Boolean,
    )

    private val lock = Any()
    private val ring = ArrayDeque<StreamFrame>(minOf(maxRingCapacity, 256))
    private val latestSeqAtomic = AtomicLong(0L)
    private var nextSeq: Long = 1L
    private var upstreamRefs: Int = 0
    private val subscribers = CopyOnWriteArraySet<(StreamFrame) -> Unit>()

    fun publish(type: String, payloadJson: String): Long {
        val frame: StreamFrame
        synchronized(lock) {
            val assignedSeq = nextSeq++
            frame = StreamFrame(
                seq = assignedSeq,
                type = type,
                payloadJson = payloadJson,
            )
            if (ring.size >= maxRingCapacity) {
                ring.removeFirst()
            }
            ring.addLast(frame)
            latestSeqAtomic.set(assignedSeq)
        }
        for (listener in subscribers) {
            runCatching { listener(frame) }
        }
        return frame.seq
    }

    fun eventsAfter(afterSeq: Long): List<StreamFrame> = synchronized(lock) {
        collectFramesAfterLocked(afterSeq)
    }

    fun replayAfter(afterSeq: Long): ReplaySnapshot = synchronized(lock) {
        val currentLatest = latestSeqAtomic.get()
        val cursorReset = afterSeq > currentLatest
        val effectiveAfterSeq = if (cursorReset || afterSeq < 0L) 0L else afterSeq
        ReplaySnapshot(
            effectiveAfterSeq = effectiveAfterSeq,
            frames = collectFramesAfterLocked(effectiveAfterSeq),
            cursorReset = cursorReset,
        )
    }

    private fun collectFramesAfterLocked(afterSeq: Long): List<StreamFrame> {
        val size = ring.size
        if (size == 0) return emptyList()
        val firstSeq = ring.first().seq
        val lastSeq = ring.last().seq
        if (afterSeq >= lastSeq) return emptyList()
        val startIdx = if (afterSeq < firstSeq) 0 else (afterSeq - firstSeq + 1L).toInt().coerceIn(0, size)
        val count = size - startIdx
        val result = ArrayList<StreamFrame>(count)
        for (i in startIdx until size) {
            result.add(ring[i])
        }
        return result
    }

    fun acquireUpstream(): Int = synchronized(lock) {
        upstreamRefs += 1
        upstreamRefs
    }

    fun releaseUpstream(): Int = synchronized(lock) {
        if (upstreamRefs > 0) {
            upstreamRefs -= 1
        }
        upstreamRefs
    }

    fun activeUpstreamCount(): Int = synchronized(lock) { upstreamRefs }

    fun latestSeq(): Long = latestSeqAtomic.get()

    fun subscribe(listener: (StreamFrame) -> Unit): () -> Unit {
        subscribers.add(listener)
        return { subscribers.remove(listener) }
    }

    companion object {
        const val DEFAULT_RING_CAPACITY = 512
        private val SSE_LINE_SPLIT_REGEX = Regex("\\r\\n|\\r|\\n")
    }
}
