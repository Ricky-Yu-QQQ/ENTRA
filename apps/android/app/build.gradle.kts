plugins {
    id("com.android.application") version "9.1.0"
    id("org.jetbrains.kotlin.plugin.compose") version "2.2.10"
}

val avatarPage = layout.buildDirectory.file("generated/avatars/avatars.html")
val bundleAvatars = tasks.register<Exec>("bundleAvatars") {
    val studio = file("../../desktop/tools/bot-motion")
    inputs.files(fileTree(studio) { include("*.js", "build.mjs") },
        file("../../desktop/tools/bot-avatar-studio/src/shapes.js"),
        file("../../desktop/tools/bot-avatar-studio/src/springs.js"), file("../../../package-lock.json"))
    outputs.file(avatarPage)
    commandLine("node", studio.resolve("build.mjs"), "--android", avatarPage.get().asFile)
}

val launchPage = layout.buildDirectory.file("generated/launch/launch.html")
val bundleLaunch = tasks.register<Exec>("bundleLaunch") {
    val script = file("../scripts/build-launch.mjs")
    inputs.files(script, fileTree("../../desktop/src/launch"), file("../../desktop/src/wordmark.ts"),
        file("../../../package-lock.json"))
    outputs.file(launchPage)
    commandLine("node", script, launchPage.get().asFile)
}

val syncMobileAssets = tasks.register<Sync>("syncMobileAssets") {
    dependsOn(bundleAvatars, bundleLaunch)
    from(launchPage)
    from(avatarPage)
    from("../../client/assets") {
        include("fonts/Inter-Regular.ttf", "fonts/Inter-Medium.ttf", "fonts/Inter-SemiBold.ttf", "fonts/Inter-Bold.ttf", "fonts/OFL.txt")
    }
    from("../../desktop/src/assets") { include("entra-wordmark-dark.jpeg", "entra-wordmark-light.jpeg") }
    from("../../desktop/public") { include("THIRD-PARTY-ICONS.txt", "THIRD-PARTY-AVATARS.txt") }
    from("../../../packages/contracts/workbench.json")
    into(layout.buildDirectory.dir("generated/mobile-assets"))
}

val desktopBrandResources = layout.buildDirectory.dir("generated/desktop-brand")
val syncDesktopBrand = tasks.register<Sync>("syncDesktopBrand") {
    from("../../desktop/src-tauri/icons/icon.png") { rename { "ic_entra.png" } }
    from("../../desktop/src/assets/workspace-icon.jpeg") { rename { "ic_entra_workspace.jpeg" } }
    into(desktopBrandResources.map { it.dir("drawable-nodpi") })
}

android {
    namespace = "dev.entra.entra_client"
    compileSdk = 36
    // NativeActivity uses Chinese resources even on English systems.
    bundle.language.enableSplit = false
    ndkVersion = "27.1.12297006"

    defaultConfig {
        applicationId = "dev.entra.entra_client"
        minSdk = 24
        targetSdk = 36
        versionCode = providers.gradleProperty("entraAndroidVersionCode").get().toInt()
        versionName = providers.gradleProperty("entraAndroidVersionName").get()
        ndk { abiFilters += "arm64-v8a" }
    }

    val releaseStoreFile = providers.environmentVariable("ENTRA_ANDROID_KEYSTORE_FILE")
        .orElse(providers.gradleProperty("entraAndroidKeystoreFile")).orNull?.takeIf(String::isNotBlank)
    val releaseStorePassword = providers.environmentVariable("ENTRA_ANDROID_KEYSTORE_PASSWORD")
        .orElse(providers.gradleProperty("entraAndroidKeystorePassword")).orNull?.takeIf(String::isNotBlank)
    val releaseKeyAlias = providers.environmentVariable("ENTRA_ANDROID_KEY_ALIAS")
        .orElse(providers.gradleProperty("entraAndroidKeyAlias")).orNull?.takeIf(String::isNotBlank)
    val releaseKeyPassword = providers.environmentVariable("ENTRA_ANDROID_KEY_PASSWORD")
        .orElse(providers.gradleProperty("entraAndroidKeyPassword")).orNull?.takeIf(String::isNotBlank)
    val hasReleaseSigning = releaseStoreFile != null && releaseStorePassword != null &&
        releaseKeyAlias != null && releaseKeyPassword != null

    if (hasReleaseSigning) {
        signingConfigs {
            create("release") {
                storeFile = file(releaseStoreFile)
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        debug { applicationIdSuffix = ".nativepreview" }
        release {
            isMinifyEnabled = false
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    buildFeatures { compose = true }

    sourceSets["main"].kotlin.directories.add("../platform/src/main/kotlin")
    sourceSets["main"].res.directories.add(desktopBrandResources.get().asFile.path)
    sourceSets["main"].assets.directories.add(layout.buildDirectory.dir("generated/mobile-assets").get().asFile.path)

    compileOptions {
        isCoreLibraryDesugaringEnabled = true
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

tasks.named("preBuild") { dependsOn(syncMobileAssets, syncDesktopBrand) }

val nativeTailnet = rootProject.layout.projectDirectory.dir("../server/native-tailnet")
val tailnetArchive = layout.buildDirectory.file("generated/tailnet/entra-tailnet.aar")
val buildTailnet by tasks.registering(Exec::class) {
    inputs.dir(nativeTailnet).withPathSensitivity(PathSensitivity.RELATIVE)
    outputs.file(tailnetArchive)
    environment("JAVA_HOME", System.getProperty("java.home"))
    commandLine(
        "node", nativeTailnet.file("build-mobile.mjs").asFile.absolutePath,
        tailnetArchive.get().asFile.absolutePath, layout.buildDirectory.dir("native-tailnet-tools").get().asFile.absolutePath,
    )
}

dependencies {
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20250107")
    coreLibraryDesugaring("com.android.tools:desugar_jdk_libs:2.1.5")
    implementation("androidx.activity:activity-compose:1.11.0")
    implementation("androidx.compose.material3:material3:1.3.2")
    implementation("androidx.compose.material:material-icons-core:1.7.8")
    implementation("androidx.lifecycle:lifecycle-viewmodel-ktx:2.9.3")
    implementation("org.commonmark:commonmark:0.33.0")
    implementation("org.commonmark:commonmark-ext-gfm-strikethrough:0.33.0")
    implementation("org.commonmark:commonmark-ext-gfm-tables:0.33.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.bouncycastle:bcprov-jdk18on:1.79")
    implementation("com.google.android.gms:play-services-code-scanner:16.1.0")
    implementation(files(tailnetArchive).builtBy(buildTailnet))
}
