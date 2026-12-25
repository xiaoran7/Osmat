package dev.tanner.osmat.agenthub

import java.io.BufferedReader
import java.nio.charset.StandardCharsets

/**
 * Bounded SSE wire-frame reader extracted from [NativeAgentHubKeepAliveStream]
 * to keep upstream stream orchestration focused and under the 800-line file cap.
 *
 * Author: Tanner
 */
internal object NativeSseFrameReader {
    private const val MAX_BLOCK_BUF_CAPACITY = 64 * 1024
    private const val MAX_IN_FLIGHT_BLOCK_CHARS = 4 * 1024 * 1024

    fun readFrames(
        reader: BufferedReader,
        isActive: () -> Boolean,
        onAnyFrame: () -> Unit,
        onOverflow: (effectiveId: String?) -> Boolean,
        onFrame: (effectiveId: String?, eventName: String?, wireBytes: ByteArray) -> Boolean,
    ) {
        var blockBuf = StringBuilder(256)
        var curId: String? = null
        var curCursorComment: String? = null
        var curEvent: String? = null
        var hasDataOrEvent = false
        var hasCursorComment = false
        var blockOverflowed = false

        while (isActive()) {
            val line = reader.readLine() ?: break
            if (!isActive()) break
            if (line.isEmpty()) {
                if (blockBuf.isNotEmpty() || blockOverflowed) {
                    val effectiveId = curId?.takeIf { it.isNotBlank() } ?: curCursorComment
                    if (blockOverflowed) {
                        onAnyFrame()
                        if (!onOverflow(effectiveId)) break
                    } else if (hasDataOrEvent || hasCursorComment) {
                        blockBuf.append('\n')
                        onAnyFrame()
                        val wireBytes = blockBuf.toString().toByteArray(StandardCharsets.UTF_8)
                        if (!onFrame(effectiveId, curEvent, wireBytes)) break
                    }
                    if (blockBuf.capacity() > MAX_BLOCK_BUF_CAPACITY) {
                        blockBuf = StringBuilder(256)
                    } else {
                        blockBuf.setLength(0)
                    }
                    curId = null
                    curCursorComment = null
                    curEvent = null
                    hasDataOrEvent = false
                    hasCursorComment = false
                    blockOverflowed = false
                }
                continue
            }
            if (line.startsWith(":")) {
                onAnyFrame()
                val cStr = NativeAgentHubStreamPolicy.parseCursorComment(line)
                if (cStr != null) {
                    curCursorComment = cStr
                    hasCursorComment = true
                    if (!blockOverflowed) {
                        if (blockBuf.length + line.length + 1 <= MAX_IN_FLIGHT_BLOCK_CHARS) {
                            blockBuf.append(line).append('\n')
                        } else {
                            blockOverflowed = true
                            blockBuf = StringBuilder(256)
                        }
                    }
                }
                continue
            }
            if (line.startsWith("id:")) {
                curId = line.substring(3).trim()
            } else if (line.startsWith("event:")) {
                curEvent = line.substring(6).trim()
                hasDataOrEvent = true
            } else if (line.startsWith("data:")) {
                hasDataOrEvent = true
            }
            if (!blockOverflowed) {
                if (blockBuf.length + line.length + 1 <= MAX_IN_FLIGHT_BLOCK_CHARS) {
                    blockBuf.append(line).append('\n')
                } else {
                    blockOverflowed = true
                    blockBuf = StringBuilder(256)
                }
            }
        }
    }
}
