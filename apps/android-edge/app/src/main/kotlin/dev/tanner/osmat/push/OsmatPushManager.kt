package dev.tanner.osmat.push

import android.content.Context
import android.os.Build
import android.util.Log
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import dev.tanner.osmat.BuildConfig
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.keepalive.LoopbackHttpSupport
import dev.tanner.osmat.keepalive.OsmatNotificationHelper
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.net.HttpURLConnection
import java.net.URI
import java.nio.charset.StandardCharsets
import java.time.Instant
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

internal fun computeAgentHubFcmSyncFingerprint(
    enabled: Boolean,
    baseUrl: String,
    cookie: String,
    accessToken: String,
    fcmToken: String,
    lastSyncedFingerprint: String?,
    force: Boolean,
): String? {
    if (!enabled) return null
    val cleanBase = baseUrl.trim().trimEnd('/')
    val cleanCookie = cookie.trim()
    val cleanAccess = accessToken.trim()
    val cleanToken = fcmToken.trim()
    if (cleanBase.isEmpty() || (cleanCookie.isEmpty() && cleanAccess.isEmpty()) || cleanToken.isEmpty()) {
        return null
    }
    val fp = "$cleanBase|$cleanAccess|$cleanCookie|$cleanToken"
    if (!force && fp == lastSyncedFingerprint) return null
    return fp
}

/**
 * Firebase Cloud Messaging (FCM) token cache, graceful optional init, and bridge status helper.
 * - Works gracefully even when `google-services.json` is absent (open-source/CI builds).
 * - Pre-creates the heads-up `osmat_alerts_v3` channel once notification permission
 *   is granted (leaving first-launch `targetSdk 28` channel creation to `MainActivity.onResume`).
 * - Automatically syncs ready/rotated tokens to WebView (`osmat-fcm-token-ready`) and opted-in AgentHub Gateway.
 *
 * Author: Tanner
 */
internal object OsmatPushManager {

    private const val TAG = "OsmatPushManager"
    private const val PREFS_NAME = "osmat_push_prefs"
    private const val KEY_FCM_TOKEN = "fcm_token"
    private const val KEY_TOKEN_UPDATED_AT = "fcm_token_updated_at"
    private const val KEY_AGENTHUB_FCM_SYNC = "agenthub_fcm_sync_enabled"
    internal const val UNREGISTER_CONNECT_TIMEOUT_MS = 1_500
    internal const val UNREGISTER_READ_TIMEOUT_MS = 1_500

    private val syncLock = Any()
    private val fcmSyncExecutor: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "osmat-ah-fcm-ops").apply { isDaemon = true }
    }
    @Volatile private var lastSyncedAgentHubFingerprint: String? = null
    private var agentHubSyncGeneration: Long = 0L
    private var agentHubSyncAttemptSeq: Long = 0L
    private var agentHubSyncInFlightFingerprint: String? = null
    private var agentHubSyncInFlightGeneration: Long = -1L
    private var agentHubSyncInFlightAttemptSeq: Long = 0L
    @Volatile private var onTokenReadyListener: ((String) -> Unit)? = null

    fun setOnTokenReadyListener(listener: ((String) -> Unit)?) {
        onTokenReadyListener = listener
    }

    fun isConfigured(): Boolean = BuildConfig.FCM_CONFIGURED

    fun isAgentHubFcmSyncEnabled(context: Context): Boolean = runCatching {
        context.applicationContext
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getBoolean(KEY_AGENTHUB_FCM_SYNC, false)
    }.getOrDefault(false)

    fun resetAgentHubSyncState(): Long = synchronized(syncLock) {
        lastSyncedAgentHubFingerprint = null
        agentHubSyncInFlightFingerprint = null
        agentHubSyncInFlightGeneration = -1L
        agentHubSyncInFlightAttemptSeq = 0L
        agentHubSyncAttemptSeq += 1L
        agentHubSyncGeneration += 1L
        agentHubSyncGeneration
    }

    internal fun lastSyncedAgentHubFingerprintForTest(): String? = synchronized(syncLock) {
        lastSyncedAgentHubFingerprint
    }

    internal fun agentHubSyncGenerationForTest(): Long = synchronized(syncLock) {
        agentHubSyncGeneration
    }

    fun setAgentHubFcmSyncEnabled(context: Context, enabled: Boolean) {
        if (!enabled) {
            resetAgentHubSyncState()
        }
        runCatching {
            context.applicationContext
                .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(KEY_AGENTHUB_FCM_SYNC, enabled)
                .apply()
        }
    }

    fun unregisterCachedTokenBestEffort(
        context: Context?,
        previousConfig: SecureConfigStore.AgentHubGatewayConfig,
    ): Boolean {
        val cachedToken = context?.let(::getCachedToken).orEmpty()
        if (cachedToken.isEmpty()) return false
        return unregisterTokenFromAgentHubBestEffort(previousConfig, cachedToken)
    }

    internal fun enqueueAgentHubFcmOp(task: () -> Unit) {
        fcmSyncExecutor.execute {
            runCatching(task).onFailure { err ->
                Log.w(TAG, "Queued AgentHub FCM operation failed: ${err.message}")
            }
        }
    }

    fun unregisterCachedTokenAsync(
        context: Context?,
        previousConfig: SecureConfigStore.AgentHubGatewayConfig?,
    ) {
        if (context == null || previousConfig == null) return
        if (previousConfig.baseUrl.isBlank() ||
            (previousConfig.token.isBlank() && previousConfig.cookie.isBlank())
        ) {
            return
        }
        val appCtx = context.applicationContext
        enqueueAgentHubFcmOp {
            unregisterCachedTokenBestEffort(appCtx, previousConfig)
        }
    }

    fun awaitPendingFcmOps(
        timeoutMs: Long = UNREGISTER_CONNECT_TIMEOUT_MS.toLong() + UNREGISTER_READ_TIMEOUT_MS.toLong() + 500L,
    ) {
        runCatching {
            fcmSyncExecutor.submit {}.get(timeoutMs.coerceAtLeast(100L), TimeUnit.MILLISECONDS)
        }
    }

    internal fun unregisterTokenFromAgentHubBestEffort(
        previousConfig: SecureConfigStore.AgentHubGatewayConfig,
        fcmToken: String,
        connectTimeoutMs: Int = UNREGISTER_CONNECT_TIMEOUT_MS,
        readTimeoutMs: Int = UNREGISTER_READ_TIMEOUT_MS,
        openConnection: (String) -> HttpURLConnection = { URI(it).toURL().openConnection() as HttpURLConnection },
    ): Boolean {
        val cleanToken = fcmToken.trim()
        if (cleanToken.isEmpty()) return false
        val validated = AgentHubGatewayClient.validateBaseUrl(previousConfig.baseUrl) ?: return false
        val hasBearer = previousConfig.token.isNotBlank()
        val hasCookie = previousConfig.cookie.isNotBlank() &&
            (!previousConfig.cookie.startsWith("__Host-") || validated.isHttps)
        if (!hasBearer && !hasCookie) return false
        val targetUrl = "${validated.baseUrl}/v3/remote/push/fcm/unregister"
        val payload = buildJsonObject { put("token", cleanToken) }.toString()
        var conn: HttpURLConnection? = null
        return try {
            conn = openConnection(targetUrl).apply {
                requestMethod = "POST"
                instanceFollowRedirects = false
                connectTimeout = connectTimeoutMs.coerceAtLeast(100)
                readTimeout = readTimeoutMs.coerceAtLeast(100)
                doOutput = true
                setRequestProperty("Accept", "application/json")
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                if (hasBearer) {
                    setRequestProperty("Authorization", "Bearer ${previousConfig.token}")
                } else {
                    setRequestProperty("Cookie", previousConfig.cookie)
                }
                if (validated.isHttps && previousConfig.cfClientId.isNotBlank() && previousConfig.cfClientSecret.isNotBlank()) {
                    setRequestProperty("CF-Access-Client-Id", previousConfig.cfClientId)
                    setRequestProperty("CF-Access-Client-Secret", previousConfig.cfClientSecret)
                }
            }
            conn.outputStream.use { it.write(payload.toByteArray(StandardCharsets.UTF_8)) }
            val code = LoopbackHttpSupport.readResponseCodeSafely(conn)
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            runCatching { stream?.use { it.readBytes() } }
            code in 200..299
        } catch (err: Exception) {
            Log.w(TAG, "Best-effort AgentHub FCM unregister skipped: ${err.message}")
            false
        } finally {
            runCatching { conn?.disconnect() }
        }
    }

    fun ensureFirebaseReady(context: Context): Boolean {
        if (!BuildConfig.FCM_CONFIGURED) return false
        return runCatching {
            val appCtx = context.applicationContext
            if (FirebaseApp.getApps(appCtx).isEmpty()) {
                FirebaseApp.initializeApp(appCtx) != null
            } else {
                true
            }
        }.onFailure { err ->
            Log.w(TAG, "FirebaseApp init skipped: ${err.message}")
        }.getOrDefault(false)
    }

    fun initAndSyncAsync(context: Context) {
        val appCtx = context.applicationContext
        // Defer first-launch channel creation on Android 13+ until MainActivity.onResume so
        // targetSdk 28 apps can still surface the OS compat notification prompt cleanly.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            OsmatNotificationHelper.isNotificationPermissionGranted(appCtx)
        ) {
            runCatching { OsmatNotificationHelper.ensureAlertChannel(appCtx) }
        }
        if (!ensureFirebaseReady(appCtx)) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            runCatching { FirebaseMessaging.getInstance().setNotificationDelegationEnabled(false) }
                .onFailure { err -> Log.w(TAG, "FCM notification delegation disable skipped: ${err.message}") }
        }
        refreshTokenAsync(appCtx)
    }

    fun syncAfterPermissionGrantedAsync(context: Context) {
        val appCtx = context.applicationContext
        runCatching { OsmatNotificationHelper.ensureAlertChannel(appCtx) }
        val cached = getCachedToken(appCtx)
        if (cached.isNotEmpty()) {
            runCatching { onTokenReadyListener?.invoke(cached) }
            if (isAgentHubFcmSyncEnabled(appCtx)) {
                syncTokenToAgentHubAsync(appCtx, cached, force = true)
            }
        }
        if (!ensureFirebaseReady(appCtx)) return
        refreshTokenAsync(appCtx, forceAgentHubSync = true)
    }

    fun refreshTokenAsync(
        context: Context,
        forceAgentHubSync: Boolean = false,
        onComplete: ((String?) -> Unit)? = null,
    ): Boolean {
        val appCtx = context.applicationContext
        if (!ensureFirebaseReady(appCtx)) {
            onComplete?.invoke(null)
            return false
        }
        return runCatching {
            FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
                if (!task.isSuccessful) {
                    Log.w(TAG, "FCM token fetch failed", task.exception)
                    onComplete?.invoke(null)
                    return@addOnCompleteListener
                }
                val token = task.result?.trim().orEmpty()
                if (token.isNotEmpty()) {
                    saveToken(appCtx, token)
                    runCatching { onTokenReadyListener?.invoke(token) }
                    if (isAgentHubFcmSyncEnabled(appCtx)) {
                        syncTokenToAgentHubAsync(appCtx, token, force = forceAgentHubSync)
                    }
                    onComplete?.invoke(token)
                } else {
                    onComplete?.invoke(null)
                }
            }
            true
        }.onFailure { err ->
            Log.w(TAG, "FirebaseMessaging.getInstance failed: ${err.message}")
            onComplete?.invoke(null)
        }.getOrDefault(false)
    }

    fun onTokenUpdated(context: Context, rawToken: String) {
        val clean = rawToken.trim()
        if (clean.isEmpty()) return
        val appCtx = context.applicationContext
        saveToken(appCtx, clean)
        runCatching { onTokenReadyListener?.invoke(clean) }
        if (isAgentHubFcmSyncEnabled(appCtx)) {
            syncTokenToAgentHubAsync(appCtx, clean, force = true)
        }
    }

    internal fun syncTokenToAgentHubNow(
        enabled: Boolean,
        cfg: SecureConfigStore.AgentHubGatewayConfig,
        token: String,
        force: Boolean = false,
        registerRequest: (String) -> AgentHubGatewayClient.GatewayCallResult,
    ): Boolean {
        val claimed = synchronized(syncLock) {
            val generation = agentHubSyncGeneration
            val nextFp = computeAgentHubFcmSyncFingerprint(
                enabled = enabled,
                baseUrl = cfg.baseUrl,
                cookie = cfg.cookie,
                accessToken = cfg.token,
                fcmToken = token,
                lastSyncedFingerprint = lastSyncedAgentHubFingerprint,
                force = force,
            ) ?: return false
            if (!force &&
                agentHubSyncInFlightAttemptSeq != 0L &&
                agentHubSyncInFlightGeneration == generation &&
                agentHubSyncInFlightFingerprint == nextFp
            ) {
                return false
            }
            val attemptSeq = ++agentHubSyncAttemptSeq
            agentHubSyncInFlightFingerprint = nextFp
            agentHubSyncInFlightGeneration = generation
            agentHubSyncInFlightAttemptSeq = attemptSeq
            Triple(nextFp, generation, attemptSeq)
        }
        val (nextFp, generation, attemptSeq) = claimed
        return try {
            val body = buildJsonObject {
                put("token", token)
                put("device_label", "Osmat · ${deviceDisplayName()}")
                put("platform", "android")
            }.toString()
            val res = registerRequest(body)
            if (res.ok) {
                synchronized(syncLock) {
                    if (agentHubSyncGeneration == generation && agentHubSyncAttemptSeq == attemptSeq) {
                        lastSyncedAgentHubFingerprint = nextFp
                    }
                }
            }
            Log.i(TAG, "FCM token synced to AgentHub Gateway (status=${res.status})")
            res.ok
        } finally {
            synchronized(syncLock) {
                if (agentHubSyncInFlightAttemptSeq == attemptSeq) {
                    agentHubSyncInFlightFingerprint = null
                    agentHubSyncInFlightGeneration = -1L
                    agentHubSyncInFlightAttemptSeq = 0L
                }
            }
        }
    }

    private fun syncTokenToAgentHubAsync(context: Context, token: String, force: Boolean = false) {
        val appCtx = context.applicationContext
        enqueueAgentHubFcmOp {
            val store = SecureConfigStore.getInstance(appCtx)
            val cfg = store.getAgentHubConfig()
            syncTokenToAgentHubNow(
                enabled = isAgentHubFcmSyncEnabled(appCtx),
                cfg = cfg,
                token = token,
                force = force,
            ) { body ->
                AgentHubGatewayClient(store).proxyJson("POST", "/v3/remote/push/fcm/register", body)
            }
        }
    }

    private fun saveToken(context: Context, token: String) {
        runCatching {
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString(KEY_FCM_TOKEN, token)
                .putString(KEY_TOKEN_UPDATED_AT, Instant.now().toString())
                .apply()
        }
    }

    fun getCachedToken(context: Context): String = runCatching {
        context.applicationContext
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getString(KEY_FCM_TOKEN, "")
            ?.trim()
            .orEmpty()
    }.getOrDefault("")

    fun getTokenUpdatedAt(context: Context): String = runCatching {
        context.applicationContext
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getString(KEY_TOKEN_UPDATED_AT, "")
            ?.trim()
            .orEmpty()
    }.getOrDefault("")

    fun maskToken(token: String): String {
        val clean = token.trim()
        if (clean.length <= 16) return clean
        return "${clean.take(10)}…${clean.takeLast(6)}"
    }

    fun deviceDisplayName(): String {
        val brand = Build.MANUFACTURER?.trim().orEmpty()
        val model = Build.MODEL?.trim().orEmpty()
        return when {
            brand.isEmpty() && model.isEmpty() -> "Android"
            model.startsWith(brand, ignoreCase = true) -> model
            else -> "$brand $model".trim()
        }
    }

    fun buildStatusJson(context: Context): String {
        val configured = isConfigured()
        val available = if (configured) ensureFirebaseReady(context) else false
        val token = getCachedToken(context)
        val updatedAt = getTokenUpdatedAt(context)
        return buildJsonObject {
            put("configured", configured)
            put("available", available)
            put("hasToken", token.isNotEmpty())
            put("token", token)
            put("tokenPreview", maskToken(token))
            put("deviceName", deviceDisplayName())
            put("channelId", OsmatNotificationHelper.ALERT_CHANNEL_ID)
            put("appVersion", BuildConfig.VERSION_NAME)
            put("agentHubSyncEnabled", isAgentHubFcmSyncEnabled(context))
            if (updatedAt.isNotEmpty()) put("updatedAt", updatedAt)
        }.toString()
    }
}
