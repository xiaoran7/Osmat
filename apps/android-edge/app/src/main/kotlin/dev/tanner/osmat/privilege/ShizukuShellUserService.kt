package dev.tanner.osmat.privilege

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.ContextWrapper
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.os.Binder
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Parcel
import android.os.PersistableBundle
import android.os.Process
import androidx.annotation.Keep
import dev.tanner.osmat.shizuku.IShizukuShellService
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.util.Collections
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import java.util.zip.GZIPOutputStream
import kotlin.system.exitProcess

/**
 * Privileged Shizuku `uid=2000` / `uid=0` UserService running inside `app_process`.
 *
 * Author: Tanner
 *
 * Enforces strict binary allowlisting (zero `sh -c` and zero `pm install/uninstall/clear`),
 * Display 0 isolation with transient `uiautomator dump` idle retry (`250ms`),
 * and `< 512 KB` Binder transaction caps.
 */
@Keep
class ShizukuShellUserService internal constructor(
    context: Context?,
    private val expectedCallerUid: Int?,
) : IShizukuShellService.Stub() {

    private val appContext: Context? = context?.applicationContext ?: context
    @Volatile
    private var resolvedCallerUid: Int? = expectedCallerUid?.takeIf { it > 0 }
    private val activeProcesses = Collections.synchronizedSet(HashSet<java.lang.Process>())
    private val destroying = AtomicBoolean(false)
    private val ioPool = Executors.newCachedThreadPool { r ->
        Thread(r, "osmat-shizuku-io").apply { isDaemon = true }
    }

    @Keep
    constructor() : this(null, null)

    @Keep
    constructor(context: Context) : this(
        context = context.applicationContext ?: context,
        expectedCallerUid = resolveExpectedOwnerUid(context),
    )

    override fun onTransact(code: Int, data: Parcel, reply: Parcel?, flags: Int): Boolean {
        if (code != INTERFACE_TRANSACTION) {
            val callingUid = Binder.getCallingUid()
            val authorized = isAuthorizedCallerUid(
                callingUid = callingUid,
                expectedOwnerUid = resolvedCallerUid,
                myUid = runCatching { Process.myUid() }.getOrDefault(SHELL_UID_CONST),
                ownsOsmatPackage = { uid ->
                    val owned = verifyUidOwnsOsmatPackage(appContext, uid)
                    if (owned) resolvedCallerUid = uid
                    owned
                },
            )
            if (!authorized) {
                throw SecurityException("Unauthorized caller UID $callingUid for ShizukuShellUserService")
            }
        }
        return super.onTransact(code, data, reply, flags)
    }

    override fun destroy() {
        destroying.set(true)
        synchronized(activeProcesses) { activeProcesses.toList() }
            .forEach { proc -> runCatching { proc.destroyForcibly() } }
        exitProcess(0)
    }

    override fun exec(argv: Array<String>?, timeoutMs: Long): String {
        if (destroying.get()) {
            return encodeExecJson(-1, "", "ShizukuShellUserService is shutting down", false)
        }
        val args = argv?.filterNotNull()?.takeIf { it.isNotEmpty() && it.size <= MAX_ARGS }
            ?: return encodeExecJson(-2, "", "argv must contain 1..$MAX_ARGS arguments", false)
        val binary = try {
            validateAllowedArgv(args)
        } catch (e: IllegalArgumentException) {
            return encodeExecJson(-2, "", e.message ?: "Disallowed argv", false)
        }
        val boundedTimeout = timeoutMs.coerceIn(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)
        val resolvedBin = resolveSystemBin(binary)
        val cmd = buildList(args.size) {
            add(resolvedBin)
            addAll(args.drop(1))
        }

        return try {
            val run = runBoundedProcess(cmd, boundedTimeout, MAX_STREAM_BYTES, MAX_ERR_BYTES)
            val stdout = run.stdout.toString(Charsets.UTF_8).take(MAX_TEXT_CHARS)
            val stderr = run.stderr.toString(Charsets.UTF_8).take(MAX_ERR_TEXT_CHARS)
            encodeExecJson(run.exitCode, stdout, stderr, run.timedOut)
        } catch (e: Exception) {
            encodeExecJson(-1, "", "${e::class.java.simpleName}: ${e.message.orEmpty()}", false)
        }
    }

    override fun screencap(displayId: Int): ByteArray {
        if (displayId != ShizukuController.PHYSICAL_DISPLAY_ID) return ByteArray(0)
        val cmd = listOf(resolveSystemBin("screencap"), "-p")
        val run = runCatching {
            runBoundedProcess(cmd, SCREENCAP_TIMEOUT_MS, MAX_SCREENCAP_RAW_BYTES, MAX_ERR_BYTES)
        }.getOrNull() ?: return ByteArray(0)
        if (run.timedOut || run.exitCode != 0 || run.stdout.isEmpty()) return ByteArray(0)

        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(run.stdout, 0, run.stdout.size, bounds)
        val decodeOpts = BitmapFactory.Options().apply {
            inSampleSize = if (bounds.outWidth > 900 || bounds.outHeight > 1600) 2 else 1
            inPreferredConfig = Bitmap.Config.RGB_565
        }
        val bitmap = BitmapFactory.decodeByteArray(run.stdout, 0, run.stdout.size, decodeOpts) ?: return ByteArray(0)
        return try {
            var quality = 78
            var encoded: ByteArray
            do {
                val out = ByteArrayOutputStream(96 * 1024)
                bitmap.compress(Bitmap.CompressFormat.JPEG, quality, out)
                encoded = out.toByteArray()
                quality -= 16
            } while (encoded.size > MAX_BINDER_BYTES && quality >= 22)
            if (encoded.size in 1..MAX_BINDER_BYTES) encoded else ByteArray(0)
        } finally {
            runCatching { bitmap.recycle() }
        }
    }

    override fun dumpCompactUiXmlGzip(displayId: Int): ByteArray {
        require(displayId == ShizukuController.PHYSICAL_DISPLAY_ID) {
            "uiautomator XML dump is strictly forbidden on non-0 VirtualDisplay (displayId=$displayId)"
        }
        val dumpFile = File("/data/local/tmp/osmat_ui_${Process.myPid()}.xml")
        val uiautomatorBin = resolveSystemBin("uiautomator")
        return try {
            for (attempt in 0..1) {
                runCatching { dumpFile.delete() }
                val run = runBoundedProcess(
                    listOf(uiautomatorBin, "dump", "--compressed", dumpFile.absolutePath),
                    UI_DUMP_TIMEOUT_MS,
                    MAX_ERR_BYTES,
                    MAX_ERR_BYTES,
                )
                if (run.timedOut) return errBytes("UI_DUMP_TIMEOUT")
                val combinedMsg = (run.stderr.toString(Charsets.UTF_8) + "\n" + run.stdout.toString(Charsets.UTF_8))
                val transientIdle = combinedMsg.contains("could not get idle state", ignoreCase = true)
                val validFile = dumpFile.isFile && dumpFile.length() in 1L..MAX_RAW_XML_BYTES
                if (!validFile && attempt == 0 && (transientIdle || run.exitCode != 0)) {
                    runCatching { dumpFile.delete() }
                    runCatching { Thread.sleep(IDLE_RETRY_DELAY_MS) }
                    continue
                }
                if (!validFile) {
                    val reason = combinedMsg.trim().take(160).ifBlank { "UI_DUMP_EMPTY" }
                    return errBytes(reason)
                }
                val gzipOut = ByteArrayOutputStream(32 * 1024)
                BufferedInputStream(FileInputStream(dumpFile), 16 * 1024).use { fis ->
                    GZIPOutputStream(gzipOut).use { gz ->
                        val copyBuf = ByteArray(16 * 1024)
                        while (true) {
                            val n = fis.read(copyBuf)
                            if (n <= 0) break
                            gz.write(copyBuf, 0, n)
                        }
                    }
                }
                val payload = gzipOut.toByteArray()
                return if (payload.size <= MAX_BINDER_BYTES) payload else errBytes("UI_XML_GZIP_TOO_LARGE")
            }
            errBytes("UI_DUMP_FAILED")
        } finally {
            runCatching { dumpFile.delete() }
        }
    }

    override fun setClipboardText(text: String?): Boolean {
        if (text == null || text.length > MAX_CLIPBOARD_CHARS) return false
        val base = appContext ?: return false
        val ctx = resolveClipboardContext(base)
        val mainLooper = Looper.getMainLooper() ?: return false
        val ref = AtomicReference(false)
        val runBlock = {
            runCatching {
                val cm = ctx.getSystemService(ClipboardManager::class.java) ?: return@runCatching false
                val clip = ClipData.newPlainText("osmat_input", text)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    clip.description.extras = PersistableBundle().apply {
                        putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
                    }
                }
                cm.setPrimaryClip(clip)
                true
            }.getOrDefault(false)
        }
        if (Looper.myLooper() === mainLooper) return runBlock()
        val latch = CountDownLatch(1)
        if (!Handler(mainLooper).post {
                try {
                    ref.set(runBlock())
                } finally {
                    latch.countDown()
                }
            }
        ) {
            return false
        }
        latch.await(2_000L, TimeUnit.MILLISECONDS)
        return ref.get()
    }

    private fun resolveClipboardContext(base: Context): Context {
        val pkg = when (Process.myUid()) {
            Process.SHELL_UID -> "com.android.shell"
            0 -> "root"
            else -> return base
        }
        return object : ContextWrapper(base) {
            override fun getPackageName(): String = pkg
            override fun getOpPackageName(): String = pkg
        }
    }

    internal fun validateAllowedArgv(args: List<String>): String {
        val rawBin = args.first().removePrefix(SYSTEM_BIN_PREFIX).trim()
        require('/' !in rawBin && rawBin in ALLOWED_BINARIES) { "Disallowed Shizuku binary: $rawBin" }
        require(args.all { it.length <= MAX_ARG_CHARS && '\u0000' !in it }) { "Malformed argv item" }
        if (rawBin == "cmd") {
            require(args.size >= 2 && args[1] == "package") {
                "Disallowed cmd service: ${args.getOrNull(1)}"
            }
            require(args.size >= 3 && args[2] in ALLOWED_CMD_PACKAGE_OPS) {
                "Disallowed cmd package op: ${args.getOrNull(2)}"
            }
        }
        if (rawBin == "dumpsys") {
            val service = extractDumpsysService(args)
            require(service != null && service !in SENSITIVE_DUMPSYS_SERVICES) {
                "Disallowed dumpsys service: ${service ?: "<all/invalid>"}"
            }
        }
        return rawBin
    }

    private data class BoundedProcessOutput(
        val exitCode: Int,
        val stdout: ByteArray,
        val stderr: ByteArray,
        val timedOut: Boolean,
    )

    private fun runBoundedProcess(
        cmd: List<String>,
        timeoutMs: Long,
        maxOutBytes: Int,
        maxErrBytes: Int,
    ): BoundedProcessOutput {
        val proc = ProcessBuilder(cmd).start()
        activeProcesses.add(proc)
        return try {
            runCatching { proc.outputStream.close() }
            val outFuture = drainBoundedAsync(proc.inputStream, maxOutBytes)
            val errFuture = drainBoundedAsync(proc.errorStream, maxErrBytes)
            val finished = proc.waitFor(timeoutMs, TimeUnit.MILLISECONDS)
            if (!finished) {
                proc.destroyForcibly()
            }
            val exitCode = if (!finished) -1 else runCatching { proc.exitValue() }.getOrDefault(-1)
            BoundedProcessOutput(
                exitCode = exitCode,
                stdout = runCatching { outFuture.get(500, TimeUnit.MILLISECONDS) }.getOrDefault(ByteArray(0)),
                stderr = runCatching { errFuture.get(500, TimeUnit.MILLISECONDS) }.getOrDefault(ByteArray(0)),
                timedOut = !finished,
            )
        } finally {
            activeProcesses.remove(proc)
            runCatching { if (proc.isAlive) proc.destroyForcibly() }
        }
    }

    private fun drainBoundedAsync(stream: InputStream, maxBytes: Int): Future<ByteArray> =
        ioPool.submit<ByteArray> {
            val out = ByteArrayOutputStream(4096)
            val buf = ByteArray(8192)
            runCatching {
                stream.use { input ->
                    while (true) {
                        val read = input.read(buf)
                        if (read < 0) break
                        val allowed = (maxBytes - out.size()).coerceAtLeast(0)
                        if (allowed > 0) out.write(buf, 0, minOf(read, allowed))
                    }
                }
            }
            out.toByteArray()
        }

    private fun resolveSystemBin(bareName: String): String {
        val candidate = "$SYSTEM_BIN_PREFIX$bareName"
        return if (File(candidate).exists()) candidate else bareName
    }

    private fun errBytes(reason: String): ByteArray =
        "ERR:${reason.trim().ifBlank { "UNKNOWN" }}".toByteArray(Charsets.UTF_8)

    private fun encodeExecJson(exitCode: Int, stdout: String, stderr: String, timedOut: Boolean): String =
        buildJsonObject {
            put("exitCode", exitCode)
            put("stdout", stdout)
            put("stderr", stderr)
            put("timedOut", timedOut)
        }.toString()

    companion object {
        const val OSMAT_PACKAGE_NAME = "dev.tanner.osmat"
        private const val ROOT_UID_CONST = 0
        private const val SHELL_UID_CONST = 2000
        private const val FIRST_APP_UID_CONST = 10_000
        private const val PER_USER_UID_RANGE = 100_000
        private const val SYSTEM_BIN_PREFIX = "/system/bin/"
        private const val MAX_ARGS = 64
        private const val MAX_ARG_CHARS = 2048
        private const val MAX_CLIPBOARD_CHARS = 8192
        private const val MIN_TIMEOUT_MS = 1_000L
        private const val MAX_TIMEOUT_MS = 45_000L
        private const val SCREENCAP_TIMEOUT_MS = 12_000L
        private const val UI_DUMP_TIMEOUT_MS = 10_000L
        private const val IDLE_RETRY_DELAY_MS = 250L
        private const val MAX_STREAM_BYTES = 256 * 1024
        private const val MAX_ERR_BYTES = 32 * 1024
        private const val MAX_TEXT_CHARS = 96_000
        private const val MAX_ERR_TEXT_CHARS = 16_000
        private const val MAX_SCREENCAP_RAW_BYTES = 24 * 1024 * 1024
        private const val MAX_RAW_XML_BYTES = 4L * 1024 * 1024
        private const val MAX_BINDER_BYTES = 512 * 1024

        val ALLOWED_BINARIES: Set<String> = setOf(
            "am",
            "input",
            "uiautomator",
            "dumpsys",
            "wm",
            "cmd",
            "settings",
            "device_config",
            "getprop",
            "ps",
            "df",
            "uname",
        )
        val ALLOWED_CMD_PACKAGE_OPS: Set<String> = setOf("resolve-activity", "list", "path", "dump")
        internal val SENSITIVE_DUMPSYS_SERVICES: Set<String> = setOf(
            "notification",
            "clipboard",
            "autofill",
            "account",
            "credential",
            "trust",
            "sms",
            "telecom",
            "iphonesubinfo",
        )
        private val DUMPSYS_TWO_TOKEN_FLAGS: Set<String> = setOf("-t", "-T", "--timeout", "--priority", "--skip")
        private val DUMPSYS_NO_ARG_FLAGS: Set<String> = setOf("--proto", "--pid", "--thread", "-l", "--help")
        private val DUMPSYS_SERVICE_NAME_REGEX = Regex("""^[a-zA-Z][a-zA-Z0-9_.:/-]*$""")

        internal fun extractDumpsysService(tokens: List<String>): String? {
            var i = 1
            while (i < tokens.size) {
                val tok = tokens[i]
                when {
                    tok == "--" -> {
                        val candidate = tokens.getOrNull(i + 1) ?: return null
                        return candidate.takeIf { DUMPSYS_SERVICE_NAME_REGEX.matches(it) }?.lowercase(Locale.US)
                    }
                    tok in DUMPSYS_TWO_TOKEN_FLAGS -> {
                        if (i + 1 >= tokens.size) return null
                        i += 2
                    }
                    tok in DUMPSYS_NO_ARG_FLAGS ||
                        tok.startsWith("--priority=") ||
                        tok.startsWith("--skip=") ||
                        tok.startsWith("--timeout=") ||
                        ((tok.startsWith("-t") || tok.startsWith("-T")) &&
                            tok.length > 2 &&
                            tok.substring(2).all { it.isDigit() }) -> i += 1
                    tok.startsWith("-") -> return null
                    else -> return tok.takeIf { DUMPSYS_SERVICE_NAME_REGEX.matches(it) }?.lowercase(Locale.US)
                }
            }
            return null
        }

        internal fun resolveExpectedOwnerUid(context: Context): Int? = runCatching {
            context.packageManager.getApplicationInfo(OSMAT_PACKAGE_NAME, 0).uid.takeIf { it > 0 }
        }.getOrNull()

        internal fun isAuthorizedCallerUid(
            callingUid: Int,
            expectedOwnerUid: Int?,
            myUid: Int = SHELL_UID_CONST,
            ownsOsmatPackage: ((Int) -> Boolean)? = null,
        ): Boolean {
            if (callingUid == ROOT_UID_CONST || callingUid == SHELL_UID_CONST) {
                return true
            }
            val owner = expectedOwnerUid?.takeIf { it > 0 }
            if (owner != null) {
                if (callingUid == owner) return true
                val sameAppId = (callingUid % PER_USER_UID_RANGE) == (owner % PER_USER_UID_RANGE)
                return sameAppId && (ownsOsmatPackage?.invoke(callingUid) == true)
            }
            if (callingUid >= FIRST_APP_UID_CONST && ownsOsmatPackage?.invoke(callingUid) == true) {
                return true
            }
            return myUid >= FIRST_APP_UID_CONST && callingUid == myUid
        }

        private fun verifyUidOwnsOsmatPackage(context: Context?, uid: Int): Boolean {
            if (uid < FIRST_APP_UID_CONST) return false
            context?.let { ctx ->
                val byCtx = runCatching {
                    ctx.packageManager.getPackagesForUid(uid)?.any { it == OSMAT_PACKAGE_NAME } == true
                }.getOrDefault(false)
                if (byCtx) return true
            }
            return runCatching {
                val atClass = Class.forName("android.app.ActivityThread")
                val pm = atClass.getMethod("getPackageManager").invoke(null) ?: return@runCatching false
                val pkgs = pm.javaClass.getMethod("getPackagesForUid", Int::class.javaPrimitiveType)
                    .invoke(pm, uid) as? Array<*>
                pkgs?.any { it == OSMAT_PACKAGE_NAME } == true
            }.getOrDefault(false)
        }
    }
}
