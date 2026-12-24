package dev.tanner.osmat.keepalive

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.webkit.ValueCallback

/**
 * Coordinates WebView file-chooser requests with the Android floating session overlay.
 * Guarantees each accepted [ValueCallback] settles exactly once and that the overlay
 * yields touch/visual space while the system picker is open and restores prior state on exit.
 * Author: Tanner
 */
internal class FloatingFileChooserCoordinator(
    private val setOverlayHidden: (Boolean) -> Unit,
) {
    private var pendingCallback: ((Array<Uri>?) -> Unit)? = null
    private var overlayHeld: Boolean = false

    val isActive: Boolean
        get() = pendingCallback != null

    fun start(
        filePathCallback: ValueCallback<Array<Uri>>?,
        launchPicker: () -> Unit,
    ): Boolean {
        if (filePathCallback == null) return false
        return startWithDeliver(
            deliver = { uris -> filePathCallback.onReceiveValue(uris) },
            launchPicker = launchPicker,
        )
    }

    internal fun startWithDeliver(
        deliver: (Array<Uri>?) -> Unit,
        launchPicker: () -> Unit,
    ): Boolean {
        // Settle any previous orphaned callback without flickering the overlay before re-launching.
        pendingCallback?.let { previous ->
            pendingCallback = null
            runCatching { previous(null) }
        }
        pendingCallback = deliver
        if (!overlayHeld) {
            overlayHeld = true
            setOverlayHidden(true)
        }
        return try {
            launchPicker()
            true
        } catch (_: Throwable) {
            settle(null)
            true
        }
    }

    fun onActivityResult(resultCode: Int, data: Intent?) {
        val uris = if (resultCode == Activity.RESULT_OK && data != null) {
            extractResultUris(data)
        } else {
            null
        }
        settle(uris)
    }

    internal fun onResultUris(resultOk: Boolean, uris: List<Uri>) {
        val payload = if (resultOk && uris.isNotEmpty()) uris.toTypedArray() else null
        settle(payload)
    }

    fun onActivityResumed() {
        if (isActive) settle(null)
    }

    fun onDestroy() {
        settle(null)
    }

    private fun settle(uris: Array<Uri>?) {
        val callback = pendingCallback
        pendingCallback = null
        if (overlayHeld) {
            overlayHeld = false
            setOverlayHidden(false)
        }
        if (callback != null) {
            runCatching { callback(uris) }
        }
    }

    companion object {
        internal fun extractResultUris(data: Intent): Array<Uri>? {
            val uris = buildList {
                data.clipData?.let { clip ->
                    for (i in 0 until clip.itemCount) {
                        clip.getItemAt(i)?.uri?.let(::add)
                    }
                }
                if (isEmpty()) {
                    data.data?.let(::add)
                }
            }
            return if (uris.isEmpty()) null else uris.toTypedArray()
        }
    }
}
