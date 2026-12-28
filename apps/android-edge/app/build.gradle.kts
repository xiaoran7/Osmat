import java.net.URI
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
val speechAssets = layout.buildDirectory.dir("generated/speechAssets")
val speechModelName = "vosk-model-small-cn-0.22"
val speechArchive = gradle.gradleUserHomeDir.resolve("caches/osmat/$speechModelName.zip")
val speechHash = "3af8b0e7e0f835ae9d414ce5df580237a3cfb08d586c9fbbb0f7ff29ad5b14ba"
val prepareSpeechModel = tasks.register("prepareSpeechModel") {
    inputs.property("sha256", speechHash)
    outputs.dir(speechAssets)
    doLast {
        if (!speechArchive.exists()) {
            speechArchive.parentFile.mkdirs()
            val download = speechArchive.resolveSibling("$speechModelName.part")
            val connection = URI("https://alphacephei.com/vosk/models/$speechModelName.zip").toURL().openConnection()
            connection.connectTimeout = 15_000
            connection.readTimeout = 60_000
            connection.getInputStream().use { input -> download.outputStream().use { input.copyTo(it) } }
            check(download.renameTo(speechArchive))
        }
        val digest = MessageDigest.getInstance("SHA-256").digest(speechArchive.readBytes()).joinToString("") { "%02x".format(it) }
        check(digest == speechHash) { "Invalid speech model. Remove $speechArchive and retry." }
        copy {
            from(zipTree(speechArchive))
            into(speechAssets)
        }
        speechAssets.get().file("$speechModelName/uuid").asFile.writeText(speechHash)
    }
}

val repoRoot = rootProject.file("../..")
val webDistDir = repoRoot.resolve("apps/web/dist")
val webIndexFile = webDistDir.resolve("index.html")
val webWatchedDirs = listOf(
    repoRoot.resolve("apps/web/src"),
    repoRoot.resolve("apps/web/public"),
    repoRoot.resolve("packages/protocol/src"),
    repoRoot.resolve("packages/harness/src"),
    repoRoot.resolve("packages/mobile-bridge/src"),
    repoRoot.resolve("packages/plugins/src"),
)
val webWatchedFiles = listOf(
    repoRoot.resolve("apps/web/package.json"),
    repoRoot.resolve("apps/web/index.html"),
    repoRoot.resolve("apps/web/vite.config.ts"),
)
val webAssetStamp: String = if (webDistDir.isDirectory && webIndexFile.exists()) {
    val digest = MessageDigest.getInstance("SHA-256")
    val distFiles = webDistDir.walkTopDown()
        .filter { it.isFile }
        .map { file -> file.relativeTo(webDistDir).invariantSeparatorsPath to file }
        .filter { (relPath, _) -> relPath != "wallpapers/osma-desktop.webp" }
        .sortedBy { (relPath, _) -> relPath }
        .toList()
    for ((relPath, file) in distFiles) {
        digest.update(relPath.toByteArray(Charsets.UTF_8))
        digest.update(0.toByte())
        digest.update(file.readBytes())
        digest.update(0.toByte())
    }
    digest.digest()
        .take(6)
        .joinToString("") { "%02x".format(it) }
} else {
    "missing"
}
val isPackagingBuild = gradle.startParameter.taskNames.any { rawTaskName ->
    val taskName = rawTaskName.trim()
    taskName.contains("assemble", ignoreCase = true) ||
        taskName.contains("bundle", ignoreCase = true) ||
        taskName.contains("install", ignoreCase = true) ||
        taskName.contains("package", ignoreCase = true) ||
        taskName.contains("publish", ignoreCase = true) ||
        taskName.equals("build", ignoreCase = true) ||
        taskName.endsWith(":build", ignoreCase = true)
}

val verifyWebWorkbenchAssetsFresh = tasks.register("verifyWebWorkbenchAssetsFresh") {
    onlyIf {
        isPackagingBuild || gradle.startParameter.taskNames.any {
            it.endsWith("verifyWebWorkbenchAssetsFresh", ignoreCase = true)
        }
    }
    outputs.upToDateWhen { false }
    doLast {
        if (!webIndexFile.exists()) {
            throw GradleException(
                "Missing apps/web/dist/index.html. Run `npm --workspace @osmat/web run build` before assembling Android APK.",
            )
        }
        if (webAssetStamp == "missing") {
            throw GradleException(
                "Invalid WEB_ASSET_STAMP=\"missing\" for packaging build. Run `npm --workspace @osmat/web run build` before invoking Gradle.",
            )
        }
        val distMtime = webIndexFile.lastModified()
        val newestSrc = (
            webWatchedDirs.asSequence()
                .filter { it.isDirectory }
                .flatMap { it.walkTopDown().filter { file -> file.isFile } } +
                webWatchedFiles.asSequence().filter { it.isFile }
            ).maxByOrNull { it.lastModified() }
        if (newestSrc != null && newestSrc.lastModified() > distMtime + 2_000L) {
            val relPath = newestSrc.relativeTo(repoRoot).invariantSeparatorsPath
            throw GradleException(
                "Stale apps/web/dist/index.html (older than $relPath). Run `npm --workspace @osmat/web run build` before assembling Android APK.",
            )
        }
    }
}

val syncWebWorkbenchAssets = tasks.register<Sync>("syncWebWorkbenchAssets") {
    dependsOn(verifyWebWorkbenchAssetsFresh)
    if (webDistDir.exists()) {
        from(webDistDir) {
            exclude("wallpapers/osma-desktop.webp")
        }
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
        versionCode = 21180
        versionName = "2.11.8"
        buildConfigField("boolean", "FCM_CONFIGURED", hasGoogleServicesConfig.toString())
        buildConfigField("String", "WEB_ASSET_STAMP", "\"$webAssetStamp\"")
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    flavorDimensions += "abi"
    productFlavors {
        create("arm64") {
            dimension = "abi"
            versionCode = 21180
            ndk {
                abiFilters += "arm64-v8a"
            }
        }
        create("x86_64") {
            dimension = "abi"
            versionCode = 21181
            ndk {
                abiFilters += "x86_64"
            }
        }
    }

    sourceSets.getByName("main").apply {
        assets.directories.add(generatedWebAssetsRoot.get().asFile.absolutePath)
        assets.directories.add(speechAssets.get().asFile.absolutePath)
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
    val isReleasePackagingBuild = gradle.startParameter.taskNames.any { taskName ->
        val isPackageTask = taskName.contains("assemble", ignoreCase = true) ||
            taskName.contains("bundle", ignoreCase = true) ||
            taskName.contains("install", ignoreCase = true) ||
            taskName.contains("package", ignoreCase = true)
        isPackageTask && !taskName.contains("debug", ignoreCase = true)
    }
    signingConfigs {
        if (keystore != null) {
            val storeFilePath = keystore.getProperty("storeFile")?.trim().orEmpty()
            val storePasswordValue = keystore.getProperty("storePassword")?.trim().orEmpty()
            val keyAliasValue = keystore.getProperty("keyAlias")?.trim().orEmpty()
            val keyPasswordValue = keystore.getProperty("keyPassword")?.trim().orEmpty()
            if (storeFilePath.isEmpty() || storePasswordValue.isEmpty() || keyAliasValue.isEmpty() || keyPasswordValue.isEmpty()) {
                throw GradleException(
                    "Incomplete apps/android-edge/keystore.properties: storeFile, storePassword, keyAlias, and keyPassword are all required.",
                )
            }
            val resolvedStoreFile = rootProject.file(storeFilePath)
            if (!resolvedStoreFile.isFile) {
                throw GradleException(
                    "Missing Android release keystore referenced by apps/android-edge/keystore.properties: ${resolvedStoreFile.absolutePath}",
                )
            }
            create("release") {
                storeFile = resolvedStoreFile
                storePassword = storePasswordValue
                keyAlias = keyAliasValue
                keyPassword = keyPasswordValue
            }
        } else if (isReleasePackagingBuild) {
            throw GradleException(
                "Missing apps/android-edge/keystore.properties for release build. Refusing to silently fall back to debug signing.",
            )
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
            signingConfig = signingConfigs.findByName("release")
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
        unitTests.all {
            it.systemProperty("sun.net.http.allowRestrictedHeaders", "true")
        }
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
            prepareSpeechModel,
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
    implementation("com.alphacephei:vosk-android:0.3.75")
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
