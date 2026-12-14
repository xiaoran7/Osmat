package dev.tanner.osmat.privilege

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import dev.tanner.osmat.security.BiometricGuard
import java.io.ByteArrayOutputStream
import java.security.KeyFactory
import java.security.PublicKey
import java.security.SecureRandom
import java.security.Signature
import java.security.spec.X509EncodedKeySpec
import java.util.Base64
import kotlin.math.roundToInt

/**
 * Tier 2 Shizuku & VirtualDisplay privilege controller with fail-closed StrongBox/TEE
 * real `SHA256withECDSA` cryptographic arming, Display 0 vs non-0 VirtualDisplay isolation,
 * lockscreen honesty, and resolution-independent `[0, 1]` coordinate scaling.
 *
 * Author: Tanner
 */
class ShizukuController(
    private val isKeyguardLockedProvider: () -> Boolean = { false },
    private val hardwarePublicKeyProvider: (() -> PublicKey?)? = null,
    private val armIdleTtlMs: Long = DEFAULT_ARM_IDLE_TTL_MS,
    private val clockMs: () -> Long = System::currentTimeMillis,
) {

    @Volatile
    private var armedState: Boolean = false

    @Volatile
    private var lastArmedActivityAtMs: Long = 0L

    @Volatile
    var lastSignatureHex: String? = null
        private set

    @Volatile
    var armMode: String = "disarmed"
        private set

    private data class PendingArmChallenge(
        val nonce: String,
        val timestampMs: Long,
        val challengeBytes: ByteArray,
        val expiresAtMs: Long,
    )

    private val challengeLock = Any()

    @Volatile
    private var pendingChallenge: PendingArmChallenge? = null

    val isArmed: Boolean
        get() {
            if (!armedState) return false
            if (armIdleTtlMs > 0L && (clockMs() - lastArmedActivityAtMs) > armIdleTtlMs) {
                disarm()
                return false
            }
            return true
        }

    fun touchArmedActivity() {
        if (isArmed) {
            lastArmedActivityAtMs = clockMs()
        }
    }

    fun isKeyguardLocked(): Boolean = runCatching { isKeyguardLockedProvider() }.getOrDefault(false)

    data class IssuedArmChallenge(
        val nonce: String,
        val timestampMs: Long,
        val challengeBase64: String,
        val challengeBytes: ByteArray,
    )

    fun issueArmChallenge(target: String = "shizuku_screen_actuation"): IssuedArmChallenge {
        val nonceBytes = ByteArray(16).also { secureRandom.nextBytes(it) }
        val nonce = nonceBytes.joinToString("") { "%02x".format(it) }
        val now = clockMs()
        val bytes = BiometricGuard.buildCanonicalChallenge(
            action = "arm_shizuku",
            target = target,
            nonce = nonce,
            timestampMs = now,
        )
        synchronized(challengeLock) {
            pendingChallenge = PendingArmChallenge(
                nonce = nonce,
                timestampMs = now,
                challengeBytes = bytes,
                expiresAtMs = now + CHALLENGE_TTL_MS,
            )
        }
        return IssuedArmChallenge(
            nonce = nonce,
            timestampMs = now,
            challengeBase64 = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes),
            challengeBytes = bytes,
        )
    }

    data class ActuationResult(
        val ok: Boolean,
        val code: String,
        val displayId: Int,
        val targetX: Int?,
        val targetY: Int?,
        val detail: String,
    )

    class VirtualDisplaySession(
        val displayId: Int,
        val width: Int,
        val height: Int,
        val densityDpi: Int,
        val virtualDisplay: VirtualDisplay,
        val imageReader: ImageReader,
    ) : AutoCloseable {
        @Volatile
        private var lastFrameJpeg: ByteArray = ByteArray(0)

        /**
         * Reads the newest RGBA_8888 frame rendered into the VirtualDisplay surface and encodes
         * a bounded JPEG (`<= 512 KB`). Reuses the latest cached frame when the surface is idle.
         */
        fun captureJpegBytes(quality: Int = 78): ByteArray {
            val image = runCatching { imageReader.acquireLatestImage() }.getOrNull()
                ?: return lastFrameJpeg
            return try {
                val plane = image.planes.firstOrNull() ?: return lastFrameJpeg
                val pixelStride = plane.pixelStride.coerceAtLeast(4)
                val rowStride = plane.rowStride
                val rowPadding = (rowStride - pixelStride * width).coerceAtLeast(0)
                val paddedWidth = width + rowPadding / pixelStride
                val fullBmp = Bitmap.createBitmap(paddedWidth, height, Bitmap.Config.ARGB_8888)
                try {
                    plane.buffer.rewind()
                    fullBmp.copyPixelsFromBuffer(plane.buffer)
                    val cropped = if (paddedWidth != width) {
                        Bitmap.createBitmap(fullBmp, 0, 0, width, height)
                    } else {
                        fullBmp
                    }
                    try {
                        val out = ByteArrayOutputStream(32 * 1024)
                        cropped.compress(Bitmap.CompressFormat.JPEG, quality.coerceIn(40, 95), out)
                        var bytes = out.toByteArray()
                        if (bytes.size > 512 * 1024) {
                            out.reset()
                            cropped.compress(Bitmap.CompressFormat.JPEG, 55, out)
                            bytes = out.toByteArray()
                        }
                        if (bytes.isNotEmpty()) lastFrameJpeg = bytes
                        bytes
                    } finally {
                        if (cropped !== fullBmp) cropped.recycle()
                    }
                } finally {
                    fullBmp.recycle()
                }
            } catch (_: Exception) {
                lastFrameJpeg
            } finally {
                runCatching { image.close() }
            }
        }

        override fun close() {
            lastFrameJpeg = ByteArray(0)
            runCatching { virtualDisplay.release() }
            runCatching { imageReader.close() }
        }
    }

    /**
     * Arms Shizuku actuation ONLY after cryptographically verifying a real `SHA256withECDSA`
     * DER signature produced by an EC P-256 hardware/enrolled key over the challenge bytes.
     */
    fun armWithVerifiedSignature(
        signatureDerBytes: ByteArray,
        challengeBytes: ByteArray,
        publicKey: PublicKey,
    ): Boolean {
        if (signatureDerBytes.isEmpty() || challengeBytes.isEmpty()) return false
        val verified = runCatching {
            Signature.getInstance(SIGNATURE_ALGORITHM).run {
                initVerify(publicKey)
                update(challengeBytes)
                verify(signatureDerBytes)
            }
        }.getOrDefault(false)
        if (!verified) return false
        lastSignatureHex = signatureDerBytes.joinToString("") { "%02x".format(it) }
        armMode = "strongbox_ecdsa_verified"
        lastArmedActivityAtMs = clockMs()
        armedState = true
        return true
    }

    /**
     * Verifies a hex-encoded DER ECDSA signature against the single-use pending challenge
     * (or explicit [challengeBytes]) strictly using the device hardware key provider.
     * Caller-supplied public keys are never accepted.
     */
    fun armWithSignature(
        ecdsaSignatureHex: String,
        challengeBytes: ByteArray? = null,
    ): Boolean {
        val sigBytes = decodeHexBytes(ecdsaSignatureHex) ?: return false
        val effectiveChallenge = challengeBytes ?: consumePendingChallenge() ?: return false
        val publicKey = runCatching { hardwarePublicKeyProvider?.invoke() }.getOrNull() ?: return false
        return armWithVerifiedSignature(sigBytes, effectiveChallenge, publicKey)
    }

    private fun consumePendingChallenge(): ByteArray? = synchronized(challengeLock) {
        val current = pendingChallenge ?: return@synchronized null
        pendingChallenge = null
        if (clockMs() > current.expiresAtMs) null else current.challengeBytes
    }

    fun disarm() {
        armedState = false
        lastArmedActivityAtMs = 0L
        lastSignatureHex = null
        armMode = "disarmed"
        synchronized(challengeLock) { pendingChallenge = null }
    }

    /**
     * Android `uiautomator dump` cannot isolate non-0 displays without freezing or
     * mis-capturing Display 0. Strictly permit XML dumps on physical Display 0 only;
     * non-0 `720x1280` VirtualDisplays must use pure visual frames / normalized anchors.
     */
    fun canDumpUiXml(displayId: Int): Boolean = displayId == PHYSICAL_DISPLAY_ID

    /**
     * Evaluates all fail-closed safety invariants in strict priority order and computes
     * the display-pinned tap command without ever falling back from non-0 `displayId` to Display 0.
     */
    fun evaluateOrDispatchTap(
        displayId: Int,
        xNorm: Double,
        yNorm: Double,
        widthPx: Int,
        heightPx: Int,
        fenceVerdict: CashierHardFence.FenceVerdict,
    ): ActuationResult {
        if (fenceVerdict.blocked) {
            val signal = fenceVerdict.matchedSignal ?: "cashier_surface"
            val reason = fenceVerdict.reasonCode ?: "CASHIER_FENCE"
            return ActuationResult(
                ok = false,
                code = "CASHIER_HARD_FENCE_BLOCKED",
                displayId = displayId,
                targetX = null,
                targetY = null,
                detail = "Blocked by CashierHardFence ($reason: $signal); handoff to physical Display 0 required.",
            )
        }

        if (!isArmed) {
            return ActuationResult(
                ok = false,
                code = "SHIZUKU_DISARMED",
                displayId = displayId,
                targetX = null,
                targetY = null,
                detail = "Shizuku actuator is disarmed; StrongBox EC P-256 signature required.",
            )
        }

        if (isKeyguardLocked()) {
            return ActuationResult(
                ok = false,
                code = "USER_UNLOCK_REQUIRED",
                displayId = displayId,
                targetX = null,
                targetY = null,
                detail = "Honest lockscreen boundary: vivo/Android 17 blocks VirtualDisplay app rendering while keyguard is locked.",
            )
        }

        val validGeometry = displayId >= 0 &&
            xNorm.isFinite() &&
            yNorm.isFinite() &&
            xNorm in 0.0..1.0 &&
            yNorm in 0.0..1.0 &&
            widthPx > 0 &&
            heightPx > 0

        if (!validGeometry) {
            return ActuationResult(
                ok = false,
                code = "INVALID_NORMALIZED_COORDS",
                displayId = displayId,
                targetX = null,
                targetY = null,
                detail = "Normalized coords must be within [0.0, 1.0] with positive screen dimensions (displayId=$displayId).",
            )
        }

        val px = (xNorm * widthPx).roundToInt().coerceIn(0, widthPx - 1)
        val py = (yNorm * heightPx).roundToInt().coerceIn(0, heightPx - 1)
        touchArmedActivity()
        return ActuationResult(
            ok = true,
            code = "TAP_READY",
            displayId = displayId,
            targetX = px,
            targetY = py,
            detail = "input -d $displayId tap $px $py",
        )
    }

    /**
     * Builds the read-only Shizuku `uid=2000` diagnostic command inspecting Android 12–17
     * `PhantomProcessList` limits (`signal 9` Termux child-process killer).
     */
    fun buildPhantomProcessCheckCommand(): String =
        "device_config get activity_manager max_phantom_processes && " +
            "settings get global settings_enable_monitor_phantom_processes"

    /**
     * Allocates an isolated `720x1280` (default) background [VirtualDisplay] backed by an
     * RGBA_8888 [ImageReader] surface so background automation never disturbs Display 0.
     */
    @SuppressLint("WrongConstant")
    fun createVirtualDisplaySession(
        context: Context,
        width: Int = DEFAULT_VD_WIDTH,
        height: Int = DEFAULT_VD_HEIGHT,
        densityDpi: Int = DEFAULT_VD_DPI,
    ): VirtualDisplaySession? {
        require(width > 0 && height > 0 && densityDpi > 0) {
            "VirtualDisplay dimensions and densityDpi must be positive."
        }
        val displayManager = context.getSystemService(DisplayManager::class.java) ?: return null
        var reader: ImageReader? = null
        return try {
            reader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, MAX_IMAGE_BUFFERS)
            val flags = DisplayManager.VIRTUAL_DISPLAY_FLAG_PUBLIC or
                DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY or
                VIRTUAL_DISPLAY_FLAG_DESTROY_CONTENT_ON_REMOVAL
            val created = displayManager.createVirtualDisplay(
                VIRTUAL_DISPLAY_NAME,
                width,
                height,
                densityDpi,
                reader.surface,
                flags,
            )
            val display = created?.display
            if (created == null || display == null || !display.isValid || display.displayId == PHYSICAL_DISPLAY_ID) {
                runCatching { created?.release() }
                runCatching { reader.close() }
                null
            } else {
                VirtualDisplaySession(
                    displayId = display.displayId,
                    width = width,
                    height = height,
                    densityDpi = densityDpi,
                    virtualDisplay = created,
                    imageReader = reader,
                )
            }
        } catch (_: Exception) {
            runCatching { reader?.close() }
            null
        }
    }

    companion object {
        const val PHYSICAL_DISPLAY_ID = 0
        const val DEFAULT_VD_WIDTH = 720
        const val DEFAULT_VD_HEIGHT = 1280
        const val DEFAULT_VD_DPI = 240
        const val DEFAULT_ARM_IDLE_TTL_MS = 15 * 60 * 1000L
        private const val CHALLENGE_TTL_MS = 120_000L
        private const val SIGNATURE_ALGORITHM = "SHA256withECDSA"
        private const val MAX_IMAGE_BUFFERS = 2
        private const val VIRTUAL_DISPLAY_NAME = "OsmatVirtualDisplay"
        private const val VIRTUAL_DISPLAY_FLAG_DESTROY_CONTENT_ON_REMOVAL = 1 shl 8
        private val secureRandom = SecureRandom()

        fun decodeEcPublicKey(publicKeyDerBase64: String?): PublicKey? {
            val encoded = publicKeyDerBase64?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            return runCatching {
                val der = try {
                    Base64.getUrlDecoder().decode(encoded)
                } catch (_: IllegalArgumentException) {
                    Base64.getDecoder().decode(encoded)
                }
                KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(der))
            }.getOrNull()
        }

        private fun decodeHexBytes(hex: String): ByteArray? {
            val clean = hex.trim()
            if (clean.length < 16 || clean.length % 2 != 0) return null
            val out = ByteArray(clean.length / 2)
            for (i in out.indices) {
                val hi = Character.digit(clean[i * 2], 16)
                val lo = Character.digit(clean[i * 2 + 1], 16)
                if (hi < 0 || lo < 0) return null
                out[i] = ((hi shl 4) or lo).toByte()
            }
            return out
        }
    }
}
