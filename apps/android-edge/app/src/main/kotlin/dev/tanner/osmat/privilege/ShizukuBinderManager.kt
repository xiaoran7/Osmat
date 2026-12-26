package dev.tanner.osmat.privilege

import android.app.KeyguardManager
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.Build
import android.os.DeadObjectException
import android.os.IBinder
import android.os.RemoteException
import android.os.TransactionTooLargeException
import android.provider.Settings
import android.util.Log
import dev.tanner.osmat.BuildConfig
import dev.tanner.osmat.security.BiometricGuard
import dev.tanner.osmat.shizuku.IShizukuShellService
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import rikka.shizuku.Shizuku
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.util.concurrent.CopyOnWriteArrayList
import java.util.zip.GZIPInputStream

/**
 * Real Rikka Shizuku SDK Binder manager for Osmat Android Edge v2.0.0.
 *
 * Author: Tanner
 *
 * Manages passive binder inspection, runtime permission requests, mutex-guarded
 * `Shizuku.bindUserService(...)` with `IBinder.DeathRecipient`, fail-closed disarm on
 * privilege loss, 1-tap Shizuku / Wireless Debugging launchers, and the atomic
 * emergency kill switch (`disarmAndKillSwitch`).
 */
class ShizukuBinderManager(
    private val context: Context?,
    val controller: ShizukuController = ShizukuController(
        isKeyguardLockedProvider = {
            context?.getSystemService(KeyguardManager::class.java)?.isKeyguardLocked == true
        },
        hardwarePublicKeyProvider = if (context != null) {
            {
                val hasStrongBox = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P &&
                    runCatching {
                        context.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)
                    }.getOrDefault(false)
                runCatching {
                    ShizukuController.decodeEcPublicKey(
                        BiometricGuard.ensureHardwareKeyPair(hasStrongBox).publicKeyDerBase64,
                    )
                }.getOrNull()
            }
        } else {
            null
        },
    ),
    private val probe: ShizukuRuntimeProbe = DefaultShizukuRuntimeProbe(context),
) {

    data class ShizukuStatusSnapshot(
        val installed: Boolean,
        val binderAlive: Boolean,
        val version: Int,
        val uid: Int,
        val privilegeMode: String,
        val permissionGranted: Boolean,
        val serviceBound: Boolean,
        val armed: Boolean,
        val armMode: String,
        val keyguardLocked: Boolean,
        val virtualDisplayId: Int?,
        val lastError: String?,
    ) {
        fun toJson(): JsonObject = buildJsonObject {
            put("installed", installed)
            put("binderAlive", binderAlive)
            put("version", version)
            put("uid", uid)
            put("privilegeMode", privilegeMode)
            put("permissionGranted", permissionGranted)
            put("serviceBound", serviceBound)
            put("armed", armed)
            put("armMode", armMode)
            put("keyguardLocked", keyguardLocked)
            if (virtualDisplayId != null) put("virtualDisplayId", virtualDisplayId)
            if (!lastError.isNullOrBlank()) put("lastError", lastError)
        }
    }

    data class ShizukuExecResult(
        val exitCode: Int,
        val stdout: String = "",
        val stderr: String = "",
        val timedOut: Boolean = false,
        val binderError: String? = null,
    ) {
        val ok: Boolean get() = binderError == null && !timedOut && exitCode == 0
    }

    data class ShizukuXmlDumpResult(
        val xml: String = "",
        val error: String? = null,
    ) {
        val ok: Boolean get() = error == null && xml.isNotEmpty()
    }

    data class ShizukuArmResult(
        val ok: Boolean,
        val armed: Boolean,
        val armMode: String,
        val snapshot: ShizukuStatusSnapshot,
        val code: String? = null,
        val error: String? = null,
    )

    private val json = Json { ignoreUnknownKeys = true }
    private val bindMutex = Mutex()
    private val stateLock = Any()
    private val killCallbacks = CopyOnWriteArrayList<() -> Unit>()

    @Volatile private var boundService: IShizukuShellService? = null
    @Volatile private var activeBinder: IBinder? = null
    @Volatile private var activeDeathRecipient: IBinder.DeathRecipient? = null
    @Volatile private var activeConnection: ServiceConnection? = null
    @Volatile private var pendingBind: CompletableDeferred<IShizukuShellService?>? = null
    @Volatile private var pendingConnection: ServiceConnection? = null
    @Volatile private var activeStepJob: Job? = null
    @Volatile var virtualDisplayId: Int? = null
    @Volatile private var lastErrorText: String? = null
    @Volatile private var wasBinderAlive: Boolean = false
    @Volatile private var wasPermissionGranted: Boolean = false

    @Volatile
    private var cachedSnapshot: ShizukuStatusSnapshot = ShizukuStatusSnapshot(
        installed = false, binderAlive = false, version = 0, uid = -1,
        privilegeMode = "none", permissionGranted = false, serviceBound = false,
        armed = false, armMode = "disarmed", keyguardLocked = false,
        virtualDisplayId = null, lastError = null,
    )

    private val binderReceivedListener = Shizuku.OnBinderReceivedListener { refreshState() }
    private val binderDeadListener = Shizuku.OnBinderDeadListener {
        disarmOnPrivilegeLoss("Shizuku binder disconnected.", unbind = true)
    }
    private val permissionResultListener = Shizuku.OnRequestPermissionResultListener { reqCode, grantResult ->
        if (reqCode == REQ_CODE_SHIZUKU) {
            if (grantResult != PackageManager.PERMISSION_GRANTED) {
                disarmOnPrivilegeLoss("Shizuku permission denied by user.", unbind = true)
            } else {
                lastErrorText = null
                refreshState()
            }
        }
    }

    init {
        runCatching {
            probe.registerListeners(
                onBinderReceived = binderReceivedListener,
                onBinderDead = binderDeadListener,
                onPermissionResult = permissionResultListener,
            )
        }
        refreshState()
    }

    private fun buildUserServiceArgs(): Shizuku.UserServiceArgs? {
        val ctx = context ?: return null
        return Shizuku.UserServiceArgs(
            ComponentName(ctx.packageName, ShizukuShellUserService::class.java.name),
        )
            .tag(SERVICE_TAG)
            .daemon(false)
            .processNameSuffix(PROCESS_SUFFIX)
            .debuggable(BuildConfig.DEBUG)
            .version(BuildConfig.VERSION_CODE)
    }

    /**
     * Passive status check: reads PackageManager & Shizuku static binder state WITHOUT
     * spawning `:shizuku_shell` while idle. Disarms fail-closed when observed binder or
     * permission privilege is lost.
     */
    fun refreshState(): ShizukuStatusSnapshot = refreshStateInternal(allowPrivilegeLossCheck = true)

    private fun refreshStateInternal(allowPrivilegeLossCheck: Boolean): ShizukuStatusSnapshot {
        val installed = runCatching { probe.isPackageInstalled() }.getOrDefault(false)
        val binderAlive = runCatching { probe.pingBinder() }.getOrDefault(false)
        val prevBinderAlive: Boolean
        val prevPermissionGranted: Boolean
        val hasBoundService: Boolean
        synchronized(stateLock) {
            prevBinderAlive = wasBinderAlive
            prevPermissionGranted = wasPermissionGranted
            hasBoundService = boundService != null || activeConnection != null || pendingConnection != null
        }
        if (!binderAlive) {
            synchronized(stateLock) {
                wasBinderAlive = false
                wasPermissionGranted = false
            }
            if (allowPrivilegeLossCheck && (prevBinderAlive || prevPermissionGranted || controller.isArmed || hasBoundService)) {
                val reason = when {
                    prevBinderAlive -> "Shizuku binder disconnected."
                    prevPermissionGranted -> "Shizuku permission revoked."
                    else -> "Shizuku binder unavailable."
                }
                disarmOnPrivilegeLossInternal(reason, unbind = true, refresh = false)
            } else {
                clearBoundState(null)
            }
            val snap = ShizukuStatusSnapshot(
                installed = installed,
                binderAlive = false,
                version = 0,
                uid = -1,
                privilegeMode = "none",
                permissionGranted = false,
                serviceBound = false,
                armed = controller.isArmed,
                armMode = controller.armMode,
                keyguardLocked = controller.isKeyguardLocked(),
                virtualDisplayId = virtualDisplayId,
                lastError = lastErrorText ?: if (installed) {
                    "Shizuku service is not running. Start via Wireless Debugging or ADB."
                } else {
                    "Shizuku app (moe.shizuku.privileged.api) is not installed."
                },
            )
            cachedSnapshot = snap
            return snap
        }

        val version = runCatching { probe.getVersion() }.getOrDefault(0)
        val uid = runCatching { probe.getUid() }.getOrDefault(-1)
        val preV11 = runCatching { probe.isPreV11() }.getOrDefault(false)
        val granted = !preV11 && runCatching {
            probe.checkSelfPermission() == PackageManager.PERMISSION_GRANTED
        }.getOrDefault(false)
        synchronized(stateLock) {
            wasBinderAlive = true
            wasPermissionGranted = granted
        }
        if (allowPrivilegeLossCheck && !granted && (prevPermissionGranted || controller.isArmed || hasBoundService)) {
            val reason = when {
                preV11 -> "Shizuku v11+ is required."
                prevPermissionGranted -> "Shizuku permission revoked."
                else -> "Shizuku runtime permission not granted."
            }
            disarmOnPrivilegeLossInternal(reason, unbind = true, refresh = false)
        }
        val serviceAlive = synchronized(stateLock) {
            boundService?.asBinder()?.isBinderAlive == true
        }
        val err = when {
            preV11 -> "Shizuku v11+ is required."
            !granted -> lastErrorText ?: "Shizuku runtime permission not granted."
            else -> lastErrorText
        }
        val snap = ShizukuStatusSnapshot(
            installed = true,
            binderAlive = true,
            version = version,
            uid = uid,
            privilegeMode = when (uid) {
                0 -> "root"
                2000 -> "adb_shell"
                else -> if (uid >= 0) "uid_$uid" else "none"
            },
            permissionGranted = granted,
            serviceBound = serviceAlive,
            armed = controller.isArmed,
            armMode = controller.armMode,
            keyguardLocked = controller.isKeyguardLocked(),
            virtualDisplayId = virtualDisplayId,
            lastError = err,
        )
        cachedSnapshot = snap
        return snap
    }

    fun armWithSignature(ecdsaSignatureHex: String): ShizukuArmResult {
        fun reject(snap: ShizukuStatusSnapshot, code: String, error: String) = ShizukuArmResult(
            ok = false,
            armed = snap.armed,
            armMode = snap.armMode,
            snapshot = snap,
            code = code,
            error = error,
        )

        val preSnap = refreshState()
        if (!preSnap.binderAlive) {
            return reject(preSnap, "SHIZUKU_NOT_RUNNING", preSnap.lastError ?: "Shizuku service is not running.")
        }
        if (!preSnap.permissionGranted) {
            return reject(preSnap, "SHIZUKU_PERMISSION_NEEDED", preSnap.lastError ?: "Shizuku runtime permission not granted.")
        }
        if (controller.isKeyguardLocked()) {
            return reject(preSnap, "USER_UNLOCK_REQUIRED", "Unlock device keyguard before arming Shizuku screen actuation.")
        }
        val verified = controller.armWithSignature(ecdsaSignatureHex = ecdsaSignatureHex)
        if (!verified) {
            return reject(
                refreshState(),
                "INVALID_ECDSA_SIGNATURE",
                "Cryptographic SHA256withECDSA signature verification failed or challenge expired/missing.",
            )
        }
        val postSnap = refreshState()
        val postCode = when {
            postSnap.armed -> null
            !postSnap.binderAlive -> "SHIZUKU_NOT_RUNNING"
            !postSnap.permissionGranted -> "SHIZUKU_PERMISSION_NEEDED"
            else -> "SHIZUKU_DISARMED"
        }
        return ShizukuArmResult(
            ok = postSnap.armed,
            armed = postSnap.armed,
            armMode = postSnap.armMode,
            snapshot = postSnap,
            code = postCode,
            error = if (postSnap.armed) null else (postSnap.lastError ?: "Shizuku disarmed during readiness verification."),
        )
    }

    fun requestPermission(): Boolean {
        val snap = refreshState()
        if (!snap.binderAlive) return false
        if (snap.permissionGranted) return true
        if (runCatching { probe.isPreV11() }.getOrDefault(false)) return false
        return runCatching {
            probe.requestPermission(REQ_CODE_SHIZUKU)
            true
        }.onFailure { err ->
            lastErrorText = "requestPermission failed: ${err.message ?: err::class.java.simpleName}"
        }.getOrDefault(false)
    }

    suspend fun bindServiceSuspend(timeoutMs: Long = DEFAULT_BIND_TIMEOUT_MS): IShizukuShellService? {
        synchronized(stateLock) {
            boundService?.takeIf { it.asBinder().isBinderAlive }?.let { return it }
        }
        return bindMutex.withLock {
            synchronized(stateLock) {
                boundService?.takeIf { it.asBinder().isBinderAlive }?.let { return@withLock it }
            }
            val snap = refreshState()
            if (!snap.binderAlive || !snap.permissionGranted) return@withLock null
            val serviceArgs = buildUserServiceArgs()
            val deferred = CompletableDeferred<IShizukuShellService?>()

            val connection = object : ServiceConnection {
                override fun onServiceConnected(name: ComponentName?, service: IBinder?) {
                    val iface = service?.let { IShizukuShellService.Stub.asInterface(it) }
                    if (iface == null || !service.isBinderAlive) {
                        clearIfPending(deferred)
                        deferred.complete(null)
                        return
                    }
                    val deathRecipient = object : IBinder.DeathRecipient {
                        override fun binderDied() {
                            val isActive = synchronized(stateLock) {
                                activeBinder === service && activeDeathRecipient === this
                            }
                            if (isActive) {
                                disarmOnPrivilegeLoss("Shizuku UserService binder died.", unbind = true)
                            }
                        }
                    }
                    val linked = runCatching {
                        service.linkToDeath(deathRecipient, 0)
                        true
                    }.getOrDefault(false)
                    if (!linked) {
                        clearIfPending(deferred)
                        deferred.complete(null)
                        return
                    }
                    var stale = false
                    var prevBinder: IBinder? = null
                    var prevDeath: IBinder.DeathRecipient? = null
                    synchronized(stateLock) {
                        if (pendingBind !== deferred) {
                            stale = true
                        } else {
                            prevBinder = activeBinder
                            prevDeath = activeDeathRecipient
                            boundService = iface
                            activeBinder = service
                            activeDeathRecipient = deathRecipient
                            activeConnection = this
                            pendingBind = null
                            pendingConnection = null
                        }
                    }
                    val unlinkBinder = prevBinder
                    val unlinkDeath = prevDeath
                    if (unlinkBinder != null && unlinkDeath != null) {
                        runCatching { unlinkBinder.unlinkToDeath(unlinkDeath, 0) }
                    }
                    if (stale) {
                        runCatching { service.unlinkToDeath(deathRecipient, 0) }
                        runCatching { probe.unbindUserService(serviceArgs, this, false) }
                        deferred.complete(null)
                        return
                    }
                    lastErrorText = null
                    refreshState()
                    deferred.complete(iface)
                }

                override fun onServiceDisconnected(name: ComponentName?) {
                    val wasActive = synchronized(stateLock) {
                        when {
                            activeConnection === this -> true
                            pendingConnection === this -> {
                                pendingBind = null
                                pendingConnection = null
                                false
                            }
                            else -> false
                        }
                    }
                    if (wasActive) {
                        disarmOnPrivilegeLoss("Shizuku UserService disconnected.", unbind = true)
                    }
                    deferred.complete(null)
                }
            }

            synchronized(stateLock) {
                pendingBind = deferred
                pendingConnection = connection
            }

            val started = runCatching {
                probe.bindUserService(serviceArgs, connection)
            }.onFailure { err ->
                clearIfPending(deferred)
                lastErrorText = "bindUserService failed: ${err.message ?: err::class.java.simpleName}"
            }.getOrDefault(false)
            if (!started) {
                clearIfPending(deferred)
                return@withLock null
            }

            val resolved = try {
                withTimeoutOrNull(timeoutMs) { deferred.await() }
            } catch (e: CancellationException) {
                clearIfPending(deferred)
                runCatching { probe.unbindUserService(serviceArgs, connection, true) }
                throw e
            }
            if (resolved == null) {
                clearIfPending(deferred)
                runCatching { probe.unbindUserService(serviceArgs, connection, true) }
                lastErrorText = "Timed out binding Shizuku UserService (${timeoutMs}ms)."
                refreshState()
            }
            resolved
        }
    }

    /**
     * Executes allowlisted `argv` via `:shizuku_shell`.
     * Fails closed via [disarmOnPrivilegeLoss] on [DeadObjectException] or [RemoteException]
     * without retrying so no silent re-actuation occurs after privilege loss.
     */
    suspend fun execAllowlisted(
        argv: List<String>,
        timeoutMs: Long = DEFAULT_EXEC_TIMEOUT_MS,
        @Suppress("UNUSED_PARAMETER") idempotent: Boolean = false,
    ): ShizukuExecResult = withContext(Dispatchers.IO) {
        if (argv.isEmpty()) {
            return@withContext ShizukuExecResult(-2, stderr = "Empty argv", binderError = "EMPTY_ARGV")
        }
        val array = argv.toTypedArray()
        val svc = bindServiceSuspend()
            ?: return@withContext ShizukuExecResult(
                exitCode = -1,
                stderr = cachedSnapshot.lastError ?: "Shizuku UserService unavailable.",
                binderError = if (!cachedSnapshot.binderAlive) "SHIZUKU_NOT_RUNNING" else "SHIZUKU_PERMISSION_NEEDED",
            )
        try {
            parseExecJson(svc.exec(array, timeoutMs))
        } catch (_: TransactionTooLargeException) {
            ShizukuExecResult(-1, stderr = "Binder payload too large", binderError = "TRANSACTION_TOO_LARGE")
        } catch (e: DeadObjectException) {
            disarmOnPrivilegeLoss("Shizuku UserService died: ${e.message}", unbind = true)
            ShizukuExecResult(-1, stderr = "Shizuku binder died", binderError = "BINDER_DEAD")
        } catch (e: RemoteException) {
            disarmOnPrivilegeLoss("Shizuku RemoteException: ${e.message}", unbind = true)
            ShizukuExecResult(-1, stderr = e.message ?: "RemoteException", binderError = "REMOTE_ERROR")
        } catch (e: Exception) {
            ShizukuExecResult(-1, stderr = e.message ?: "Exec error", binderError = "EXEC_ERROR")
        }
    }

    suspend fun screencap(displayId: Int = 0): ByteArray = withContext(Dispatchers.IO) {
        if (displayId != 0) return@withContext ByteArray(0)
        val svc = bindServiceSuspend() ?: return@withContext ByteArray(0)
        try {
            svc.screencap(displayId) ?: ByteArray(0)
        } catch (e: DeadObjectException) {
            disarmOnPrivilegeLoss("Shizuku binder died during screencap: ${e.message}", unbind = true)
            ByteArray(0)
        } catch (e: RemoteException) {
            disarmOnPrivilegeLoss("Shizuku RemoteException during screencap: ${e.message}", unbind = true)
            ByteArray(0)
        } catch (_: Exception) {
            ByteArray(0)
        }
    }

    suspend fun dumpCompactUiXml(displayId: Int = 0): ShizukuXmlDumpResult = withContext(Dispatchers.IO) {
        if (displayId != 0) return@withContext ShizukuXmlDumpResult(error = "UNSUPPORTED_DISPLAY")
        val svc = bindServiceSuspend()
            ?: return@withContext ShizukuXmlDumpResult(
                error = if (!cachedSnapshot.binderAlive) "SHIZUKU_NOT_RUNNING" else "SHIZUKU_PERMISSION_NEEDED",
            )
        try {
            val gzBytes = svc.dumpCompactUiXmlGzip(displayId) ?: ByteArray(0)
            gunzipUiXml(gzBytes)
        } catch (e: DeadObjectException) {
            disarmOnPrivilegeLoss("Shizuku binder died during dumpCompactUiXml: ${e.message}", unbind = true)
            ShizukuXmlDumpResult(error = "BINDER_DEAD")
        } catch (e: RemoteException) {
            disarmOnPrivilegeLoss("Shizuku RemoteException during dumpCompactUiXml: ${e.message}", unbind = true)
            ShizukuXmlDumpResult(error = "REMOTE_ERROR")
        } catch (e: Exception) {
            ShizukuXmlDumpResult(error = e.message ?: "UI_DUMP_FAILED")
        }
    }

    suspend fun setClipboardText(text: String): Boolean = withContext(Dispatchers.IO) {
        val svc = bindServiceSuspend() ?: return@withContext false
        try {
            svc.setClipboardText(text)
        } catch (e: DeadObjectException) {
            disarmOnPrivilegeLoss("Shizuku binder died during setClipboardText: ${e.message}", unbind = true)
            false
        } catch (e: RemoteException) {
            disarmOnPrivilegeLoss("Shizuku RemoteException during setClipboardText: ${e.message}", unbind = true)
            false
        } catch (_: Exception) {
            false
        }
    }

    suspend fun selfCheck(): JsonObject {
        val snap = refreshState()
        if (!snap.binderAlive || !snap.permissionGranted) {
            return buildJsonObject {
                put("ok", false)
                put("status", snap.toJson())
                put("error", snap.lastError ?: "Shizuku not ready")
            }
        }
        val uname = execAllowlisted(listOf("uname", "-a"), timeoutMs = 5_000L, idempotent = true)
        val wmSize = execAllowlisted(listOf("wm", "size"), timeoutMs = 5_000L, idempotent = true)
        return buildJsonObject {
            put("ok", uname.ok)
            put("status", refreshState().toJson())
            put("uname", uname.stdout.trim())
            put("wmSize", wmSize.stdout.trim())
            if (!uname.ok) put("error", uname.stderr.ifBlank { uname.binderError ?: "self_check_failed" })
        }
    }

    fun openShizukuApp(): Boolean {
        val ctx = context ?: return false
        val launch = runCatching {
            ctx.packageManager.getLaunchIntentForPackage(SHIZUKU_PACKAGE)?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }.getOrNull() ?: return false
        return runCatching {
            ctx.startActivity(launch)
            true
        }.getOrDefault(false)
    }

    fun openWirelessDebuggingSettings(): Boolean {
        val ctx = context ?: return false
        val candidates = listOf(
            Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            Intent(Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        for (intent in candidates) {
            try {
                ctx.startActivity(intent)
                return true
            } catch (_: ActivityNotFoundException) {
                continue
            } catch (_: SecurityException) {
                continue
            }
        }
        return false
    }

    fun attachActiveStepJob(job: Job?) {
        activeStepJob = job
    }

    fun registerKillCallback(callback: () -> Unit) {
        killCallbacks.add(callback)
    }

    /**
     * Unified fail-closed privilege-loss teardown: disarms [ShizukuController], cancels any
     * active step job, invokes registered cache/display kill callbacks, clears bound service
     * references, unbinds `:shizuku_shell` when [unbind] is true, stores [lastErrorText], and
     * refreshes [cachedSnapshot].
     */
    fun disarmOnPrivilegeLoss(reason: String, unbind: Boolean = true) {
        disarmOnPrivilegeLossInternal(reason, unbind = unbind, refresh = true)
    }

    private fun disarmOnPrivilegeLossInternal(reason: String, unbind: Boolean, refresh: Boolean) {
        controller.disarm()
        val jobToCancel = synchronized(stateLock) {
            val current = activeStepJob
            activeStepJob = null
            current
        }
        runCatching { jobToCancel?.cancel(CancellationException(reason)) }
        for (cb in killCallbacks) {
            runCatching { cb() }
        }
        if (unbind) {
            unbindService(remove = true)
        } else {
            clearBoundState(null)
        }
        lastErrorText = reason
        if (refresh) {
            refreshStateInternal(allowPrivilegeLossCheck = false)
        }
    }

    /**
     * Atomic emergency kill switch: disarms [ShizukuController], cancels any active step job,
     * invokes registered display/cache teardown callbacks, and forcibly unbinds `:shizuku_shell`.
     */
    fun disarmAndKillSwitch() {
        disarmOnPrivilegeLoss("Emergency Shizuku kill switch activated", unbind = true)
        safeLogInfo("Shizuku disarmAndKillSwitch executed.")
    }

    fun unbindService(remove: Boolean = true) {
        val serviceArgs = buildUserServiceArgs()
        var conn: ServiceConnection? = null
        var pendingConn: ServiceConnection? = null
        synchronized(stateLock) {
            conn = activeConnection
            pendingConn = pendingConnection
        }
        clearBoundState(null)
        conn?.let { runCatching { probe.unbindUserService(serviceArgs, it, remove) } }
        val pConn = pendingConn
        if (pConn != null && pConn !== conn) {
            runCatching { probe.unbindUserService(serviceArgs, pConn, remove) }
        }
    }

    private fun clearIfPending(expected: CompletableDeferred<IShizukuShellService?>) {
        synchronized(stateLock) {
            if (pendingBind === expected) {
                pendingBind = null
                pendingConnection = null
            }
        }
    }

    private fun clearBoundState(error: String?) {
        var binder: IBinder? = null
        var death: IBinder.DeathRecipient? = null
        var pendingDef: CompletableDeferred<IShizukuShellService?>? = null
        synchronized(stateLock) {
            binder = activeBinder; death = activeDeathRecipient; pendingDef = pendingBind
            boundService = null; activeBinder = null; activeDeathRecipient = null
            activeConnection = null; pendingBind = null; pendingConnection = null
        }
        val b = binder
        val d = death
        if (b != null && d != null) runCatching { b.unlinkToDeath(d, 0) }
        pendingDef?.complete(null)
        if (error != null) lastErrorText = error
    }

    fun isReadOnlyShizukuTokens(tokens: List<String>): Boolean =
        EmbeddedPosixShell.isReadOnlyShizukuTokens(tokens)

    private fun parseExecJson(raw: String?): ShizukuExecResult {
        if (raw.isNullOrBlank()) {
            return ShizukuExecResult(-1, stderr = "Empty UserService response", binderError = "EMPTY_RESPONSE")
        }
        return runCatching {
            val obj: JsonObject = json.parseToJsonElement(raw).jsonObject
            ShizukuExecResult(
                exitCode = obj["exitCode"]?.jsonPrimitive?.intOrNull ?: -1,
                stdout = obj["stdout"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                stderr = obj["stderr"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                timedOut = obj["timedOut"]?.jsonPrimitive?.booleanOrNull == true,
            )
        }.getOrElse {
            ShizukuExecResult(0, stdout = raw)
        }
    }

    private fun gunzipUiXml(payload: ByteArray): ShizukuXmlDumpResult {
        if (payload.isEmpty()) return ShizukuXmlDumpResult(error = "EMPTY_UI_DUMP")
        if (payload.size >= 2 && payload[0] == GZIP_MAGIC_0 && payload[1] == GZIP_MAGIC_1) {
            return runCatching {
                val out = ByteArrayOutputStream(32 * 1024)
                val buf = ByteArray(8192)
                var total = 0
                GZIPInputStream(ByteArrayInputStream(payload)).use { gz ->
                    while (true) {
                        val read = gz.read(buf)
                        if (read < 0) break
                        total += read
                        if (total > MAX_DECOMPRESSED_XML_BYTES) {
                            return@runCatching ShizukuXmlDumpResult(error = "XML_DECOMPRESS_LIMIT")
                        }
                        out.write(buf, 0, read)
                    }
                }
                ShizukuXmlDumpResult(xml = out.toByteArray().toString(Charsets.UTF_8))
            }.getOrElse { ShizukuXmlDumpResult(error = "GZIP_DECODE_FAILED") }
        }
        val text = payload.toString(Charsets.UTF_8)
        return ShizukuXmlDumpResult(error = text.removePrefix("ERR:").ifBlank { "INVALID_UI_DUMP" })
    }

    private fun safeLogInfo(msg: String) {
        runCatching { Log.i(TAG, msg) }
    }

    companion object {
        private const val TAG = "ShizukuBinderManager"
        const val SHIZUKU_PACKAGE = "moe.shizuku.privileged.api"
        const val REQ_CODE_SHIZUKU = 0x4F53
        private const val SERVICE_TAG = "osmat_shizuku"
        private const val PROCESS_SUFFIX = "shizuku_shell"
        private const val DEFAULT_BIND_TIMEOUT_MS = 8_000L
        private const val DEFAULT_EXEC_TIMEOUT_MS = 15_000L
        private const val MAX_DECOMPRESSED_XML_BYTES = 4 * 1024 * 1024
        private const val GZIP_MAGIC_0 = 0x1F.toByte()
        private const val GZIP_MAGIC_1 = 0x8B.toByte()

        @Volatile
        private var sharedInstance: ShizukuBinderManager? = null

        fun getInstance(context: Context): ShizukuBinderManager {
            sharedInstance?.let { return it }
            return synchronized(this) {
                sharedInstance ?: ShizukuBinderManager(context.applicationContext).also {
                    sharedInstance = it
                }
            }
        }

        fun peekInstance(): ShizukuBinderManager? = sharedInstance

        fun triggerEmergencyKillSwitch(context: Context? = null) {
            val target = sharedInstance ?: context?.let { getInstance(it) }
            target?.disarmAndKillSwitch()
        }
    }
}
