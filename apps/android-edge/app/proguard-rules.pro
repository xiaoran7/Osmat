# Osmat Android Edge v2.0.0 R8 / ProGuard rules (Tanner)
-keepattributes JavascriptInterface, *Annotation*, Signature, InnerClasses, EnclosingMethod
-keep class com.sun.jna.** { *; }
-keep class org.vosk.** { *; }
-dontwarn java.awt.**
-dontwarn javax.swing.**

# Preserve WebView @JavascriptInterface bridge methods (including MainActivity$OsmatAndroidBridge)
-keepclassmembers class dev.tanner.osmat.MainActivity$OsmatAndroidBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keepclassmembers class dev.tanner.osmat.** {
    @android.webkit.JavascriptInterface <methods>;
}

# Preserve Shizuku UserService (all constructors & methods invoked reflectively inside app_process)
-keep class dev.tanner.osmat.privilege.ShizukuShellUserService {
    <init>(...);
    <methods>;
    *;
}
-keep class dev.tanner.osmat.privilege.** { *; }
-keep interface dev.tanner.osmat.privilege.** { *; }

# Preserve Shizuku AIDL interfaces, stubs, and Rikka Shizuku SDK classes
-keep class dev.tanner.osmat.shizuku.** { *; }
-keep interface dev.tanner.osmat.shizuku.** { *; }
-keep class dev.tanner.osmat.aidl.** { *; }
-keep interface dev.tanner.osmat.aidl.** { *; }
-keep class rikka.shizuku.** { *; }
-keep interface rikka.shizuku.** { *; }
-dontwarn rikka.shizuku.**

# Preserve Firebase Cloud Messaging service entrypoints
-keep class dev.tanner.osmat.push.OsmatFirebaseMessagingService { *; }
-keep class dev.tanner.osmat.push.OsmatPushManager { *; }
