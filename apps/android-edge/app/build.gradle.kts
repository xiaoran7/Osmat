import java.security.MessageDigest
import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.serialization)
}

val hasGoogleServicesConfig = file("google-services.json").exists()
if (hasGoogleServicesConfig) {
    apply(plugin = "com.google.gms.google-services")
}

val generatedWebAssetsRoot = layout.buildDirectory.dir("generated/webAssets")
val generatedArm64TermuxAssets = layout.buildDirectory.dir("generated/termuxAssets/arm64")
val generatedX86_64TermuxAssets = layout.buildDirectory.dir("generated/termuxAssets/x86_64")

val webDistDir = rootProject.file("../../apps/web/dist")
val webSrcDir = rootProject.file("../../apps/web/src")
val webIndexFile = file("${webDistDir.absolutePath}/index.html")
val webAssetStamp: String = if (webIndexFile.exists()) {
    MessageDigest.getInstance("SHA-256")
        .digest(webIndexFile.readBytes())
        .take(6)
        .joinToString("") { "%02x".format(it) }
} else {
    "missing"
}
val isPackagingBuild = gradle.startParameter.taskNames.any { taskName ->
    taskName.contains("assemble", ignoreCase = true) ||
        taskName.contains("bundle", ignoreCase = true) ||
        taskName.contains("install", ignoreCase = true)
}

val syncWebWorkbenchAssets = tasks.register<Sync>("syncWebWorkbenchAssets") {
    doFirst {
        if (isPackagingBuild) {
            if (!webIndexFile.exists()) {
                throw GradleException(
                    "Missing apps/web/dist/index.html. Run `npm --workspace @osmat/web run build` before assembling Android APK.",
                )
            }
            if (webSrcDir.exists()) {
                val distMtime = webIndexFile.lastModified()
                val newestSrc = webSrcDir.walkTopDown()
                    .filter { it.isFile }
                    .maxByOrNull { it.lastModified() }
                if (newestSrc != null && newestSrc.lastModified() > distMtime + 2_000L) {
                    throw GradleException(
                        "Stale apps/web/dist/index.html (older than ${newestSrc.name}). Run `npm --workspace @osmat/web run build` before assembling Android APK.",
                    )
                }
            }
        }
    }
    if (webDistDir.exists()) {
        from(webDistDir)
    }
    into(layout.buildDirectory.dir("generated/webAssets/web"))
}
val syncEmbeddedTermuxBootstrapArm64 = tasks.register<Sync>("syncEmbeddedTermuxBootstrapArm64") {
    val bootstrapDir = file("termux-bootstrap")
    if (bootstrapDir.exists()) {
        from(bootstrapDir) {
            include("bootstrap-aarch64.zip", "SHA256SUMS")
        }
    }
    into(layout.buildDirectory.dir("generated/termuxAssets/arm64/termux"))
}
val syncEmbeddedTermuxBootstrapX86_64 = tasks.register<Sync>("syncEmbeddedTermuxBootstrapX86_64") {
    val bootstrapDir = file("termux-bootstrap")
    if (bootstrapDir.exists()) {
        from(bootstrapDir) {
            include("bootstrap-x86_64.zip", "SHA256SUMS")
        }
    }
    into(layout.buildDirectory.dir("generated/termuxAssets/x86_64/termux"))
}

android {
    namespace = "dev.tanner.osmat"
    compileSdk {
        version = release(37) {
            minorApiLevel = 0
        }
    }

    defaultConfig {
        applicationId = "dev.tanner.osmat"
        minSdk = 26
        // Locked to API 28 (same as official Termux) so Android 10+ W^X SELinux rules
        // allow native execve() of embedded Termux distribution binaries in filesDir/usr/bin.
        @Suppress("ExpiredTargetSdkVersion")
        targetSdk = 28
        versionCode = 20900
        versionName = "2.9.0"
        buildConfigField("boolean", "FCM_CONFIGURED", hasGoogleServicesConfig.toString())
        buildConfigField("String", "WEB_ASSET_STAMP", "\"$webAssetStamp\"")
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    flavorDimensions += "abi"
    productFlavors {
        create("arm64") {
            dimension = "abi"
            versionCode = 20900
            ndk {
                abiFilters += "arm64-v8a"
            }
        }
        create("x86_64") {
            dimension = "abi"
            versionCode = 20901
            ndk {
                abiFilters += "x86_64"
            }
        }
    }

    sourceSets.getByName("main").apply {
        assets.directories.add(generatedWebAssetsRoot.get().asFile.absolutePath)
    }
    sourceSets.getByName("arm64").apply {
        assets.directories.add(generatedArm64TermuxAssets.get().asFile.absolutePath)
    }
    sourceSets.getByName("x86_64").apply {
        assets.directories.add(generatedX86_64TermuxAssets.get().asFile.absolutePath)
    }

    val keystore = rootProject.file("keystore.properties").takeIf { it.exists() }?.let { file ->
        Properties().apply { file.inputStream().use(::load) }
    }
    signingConfigs {
        if (keystore != null) {
            create("release") {
                storeFile = file(keystore.getProperty("storeFile"))
                storePassword = keystore.getProperty("storePassword")
                keyAlias = keystore.getProperty("keyAlias")
                keyPassword = keystore.getProperty("keyPassword")
            }
        }
    }

    buildFeatures {
        buildConfig = true
        aidl = true
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    lint {
        checkReleaseBuilds = false
        ignoreTestSources = true
        disable += setOf(
            "PropertyEscape",
            "GradleDependency",
            "NewerVersionAvailable",
            "AndroidGradlePluginVersion",
            "OldTargetApi",
        )
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

tasks.configureEach {
    if (name != "syncWebWorkbenchAssets" &&
        name != "syncEmbeddedTermuxBootstrapArm64" &&
        name != "syncEmbeddedTermuxBootstrapX86_64" && (
            name == "preBuild" ||
                (name.startsWith("merge") && name.endsWith("Assets")) ||
                (name.startsWith("generate") && name.endsWith("Assets")) ||
                (name.startsWith("compress") && name.endsWith("Assets")) ||
                name.contains("Lint")
        )
    ) {
        dependsOn(
            syncWebWorkbenchAssets,
            syncEmbeddedTermuxBootstrapArm64,
            syncEmbeddedTermuxBootstrapX86_64,
        )
    }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.biometric)
    implementation(libs.androidx.fragment)
    implementation(libs.kotlinx.coroutines.core)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.shizuku.api)
    implementation(libs.shizuku.provider)
    implementation(platform(libs.firebase.bom))
    implementation(libs.firebase.messaging)

    testImplementation(libs.junit4)
    testImplementation(libs.kotlin.test)
    testImplementation(libs.kotlin.test.junit)
    testImplementation(libs.kotlinx.coroutines.test)
}
