package dev.tanner.osmat.privilege

import android.content.Context
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.Build
import rikka.shizuku.Shizuku

/**
 * Injectable runtime probe abstracting static [rikka.shizuku.Shizuku] and [PackageManager]
 * calls so [ShizukuBinderManager] can be deterministically verified on JVM.
 *
 * Author: Tanner
 */
interface ShizukuRuntimeProbe {
    fun isPackageInstalled(): Boolean
    fun pingBinder(): Boolean
    fun getVersion(): Int
    fun getUid(): Int
    fun isPreV11(): Boolean
    fun checkSelfPermission(): Int
    fun requestPermission(requestCode: Int)
    fun bindUserService(args: Shizuku.UserServiceArgs?, connection: ServiceConnection): Boolean
    fun unbindUserService(args: Shizuku.UserServiceArgs?, connection: ServiceConnection, remove: Boolean)
    fun registerListeners(
        onBinderReceived: Shizuku.OnBinderReceivedListener,
        onBinderDead: Shizuku.OnBinderDeadListener,
        onPermissionResult: Shizuku.OnRequestPermissionResultListener,
    )
}

class DefaultShizukuRuntimeProbe(
    private val context: Context?,
) : ShizukuRuntimeProbe {
    override fun isPackageInstalled(): Boolean = runCatching {
        val pm = context?.packageManager ?: return@runCatching false
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageInfo(ShizukuBinderManager.SHIZUKU_PACKAGE, PackageManager.PackageInfoFlags.of(0))
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageInfo(ShizukuBinderManager.SHIZUKU_PACKAGE, 0)
        }
        true
    }.getOrDefault(false)

    override fun pingBinder(): Boolean = runCatching { Shizuku.pingBinder() }.getOrDefault(false)
    override fun getVersion(): Int = runCatching { Shizuku.getVersion() }.getOrDefault(0)
    override fun getUid(): Int = runCatching { Shizuku.getUid() }.getOrDefault(-1)
    override fun isPreV11(): Boolean = runCatching { Shizuku.isPreV11() }.getOrDefault(false)
    override fun checkSelfPermission(): Int = runCatching {
        Shizuku.checkSelfPermission()
    }.getOrDefault(PackageManager.PERMISSION_DENIED)

    override fun requestPermission(requestCode: Int) {
        Shizuku.requestPermission(requestCode)
    }

    override fun bindUserService(
        args: Shizuku.UserServiceArgs?,
        connection: ServiceConnection,
    ): Boolean {
        if (args == null) return false
        Shizuku.bindUserService(args, connection)
        return true
    }

    override fun unbindUserService(
        args: Shizuku.UserServiceArgs?,
        connection: ServiceConnection,
        remove: Boolean,
    ) {
        if (args != null) {
            Shizuku.unbindUserService(args, connection, remove)
        }
    }

    override fun registerListeners(
        onBinderReceived: Shizuku.OnBinderReceivedListener,
        onBinderDead: Shizuku.OnBinderDeadListener,
        onPermissionResult: Shizuku.OnRequestPermissionResultListener,
    ) {
        Shizuku.addBinderReceivedListenerSticky(onBinderReceived)
        Shizuku.addBinderDeadListener(onBinderDead)
        Shizuku.addRequestPermissionResultListener(onPermissionResult)
    }
}
