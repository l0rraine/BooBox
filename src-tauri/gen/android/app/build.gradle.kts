import java.io.FileInputStream
import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

// 签名密钥从 gen/android/keystore.properties 读（该文件已在 .gitignore 中）。
// 文件不存在时 release 产物为未签名 APK，无法安装——构建前必须先准备密钥。
val keystoreProperties = Properties().apply {
    val propFile = rootProject.file("keystore.properties")
    if (propFile.exists()) {
        FileInputStream(propFile).use { load(it) }
    }
}
val hasKeystore = keystoreProperties.getProperty("storeFile") != null &&
    keystoreProperties.getProperty("keyAlias") != null &&
    keystoreProperties.getProperty("password") != null

// Keep local fast builds separate from Tauri's release JNI files and APKs.
val fastBuild = providers.gradleProperty("booboxFast").orNull == "true"
if (fastBuild) layout.buildDirectory.set(file("build/fast"))

android {
    if (fastBuild) {
        sourceSets.getByName("main").jniLibs.setSrcDirs(listOf("build/fast/jniLibs"))
    }
    compileSdk = 36
    namespace = "com.boobox.reader"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = "com.boobox.reader"
        minSdk = 24
        targetSdk = 36
        versionCode = System.getenv("BOOBOX_VERSION_CODE")?.toInt() ?: tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = System.getenv("BOOBOX_VERSION_NAME") ?: tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    signingConfigs {
        if (hasKeystore) {
            create("release") {
                enableV2Signing = true
                enableV3Signing = true
                keyAlias = keystoreProperties["keyAlias"] as String
                keyPassword = keystoreProperties["password"] as String
                storeFile = file(keystoreProperties["storeFile"] as String)
                storePassword = keystoreProperties["password"] as String
            }
        }
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            // 书源和站点验证通道会访问明文 HTTP 的站点，与 debug 保持一致放开
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isMinifyEnabled = true
            isShrinkResources = true
            if (hasKeystore) {
                signingConfig = signingConfigs.getByName("release")
            }
            proguardFiles(
                *fileTree(".") { include("**/*.pro") }
                    .plus(getDefaultProguardFile("proguard-android-optimize.txt"))
                    .toList().toTypedArray()
            )
            // 保留原生库符号会显著增大包体；release 需要 strip 后的小体积产物
            packaging {
                jniLibs.keepDebugSymbols.clear()
            }
        }
    }
    kotlinOptions {
        jvmTarget = "1.8"
    }
    buildFeatures {
        buildConfig = true
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = "tauri.build.gradle.kts")
