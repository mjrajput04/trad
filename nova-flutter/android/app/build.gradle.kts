import java.util.Properties
import java.io.FileInputStream

plugins {
    id("com.android.application")
    id("kotlin-android")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

// Push is optional at build time.
//
// The google-services plugin FAILS the build when google-services.json is
// missing, which would mean nobody could build this app until a Firebase
// project existed. Applying it only when the file is there keeps the app
// buildable and runnable without push, and turns push on the moment the file
// is dropped in — no code change. Firebase.initializeApp() is guarded the same
// way on the Dart side (lib/push/push.dart).
val googleServicesJson = file("google-services.json")
if (googleServicesJson.exists()) {
    apply(plugin = "com.google.gms.google-services")
    logger.lifecycle("NOVA: google-services.json found — push notifications ON")
} else {
    logger.lifecycle("NOVA: no google-services.json — building WITHOUT push notifications")
}

// Release signing. The keystore and its passwords live OUTSIDE the repo and
// key.properties is gitignored: a signing key in version control is a signing
// key anyone with the repo can publish under.
val keystoreProperties = Properties()
val keystorePropertiesFile = rootProject.file("key.properties")
if (keystorePropertiesFile.exists()) {
    keystoreProperties.load(FileInputStream(keystorePropertiesFile))
}
val hasReleaseKey = keystorePropertiesFile.exists() &&
    keystoreProperties["storeFile"] != null

android {
    namespace = "com.nassphx.nova"
    compileSdk = 36
    ndkVersion = flutter.ndkVersion

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
        // flutter_local_notifications uses java.time, which minSdk 24 does not
        // have. Desugaring back-ports it instead of raising minSdk and dropping
        // every phone below Android 8.
        isCoreLibraryDesugaringEnabled = true
    }

    kotlinOptions {
        jvmTarget = JavaVersion.VERSION_17.toString()
    }

    defaultConfig {
        // The same id the TWA build used, so the app keeps its identity.
        applicationId = "com.nassphx.nova"
        // Flutter's own floor; well above what flutter_inappwebview needs,
        // and new enough for the gateway's login page to render.
        minSdk = flutter.minSdkVersion
        targetSdk = 36
        versionCode = flutter.versionCode
        versionName = flutter.versionName
    }

    signingConfigs {
        if (hasReleaseKey) {
            create("release") {
                keyAlias = keystoreProperties["keyAlias"] as String
                keyPassword = keystoreProperties["keyPassword"] as String
                storeFile = file(keystoreProperties["storeFile"] as String)
                storePassword = keystoreProperties["storePassword"] as String
            }
        }
    }

    buildTypes {
        release {
            // Without a key.properties the build falls back to the debug key so
            // `flutter run --release` still works; a shipped APK must be signed
            // with the real one.
            signingConfig = if (hasReleaseKey) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }
}

flutter {
    source = "../.."
}

dependencies {
    coreLibraryDesugaring("com.android.tools:desugar_jdk_libs:2.1.5")
}
