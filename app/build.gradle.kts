plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "com.shazverse.rxclinic"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.shazverse.rxclinic"
        minSdk = 26
        targetSdk = 35
        versionCode = 11
        versionName = "0.11"
        // The Rx Clinic server address (Cloudflare Worker). Override with the RX_CLINIC_SERVER_URL repo variable.
        buildConfigField("String", "DEFAULT_SERVER_URL", "\"${System.getenv("RX_CLINIC_SERVER_URL")?.takeIf { it.isNotBlank() } ?: "https://rx-clinic.rajkumarsurgeon34.workers.dev"}\"")
    }

    // Release signing: the key comes from GitHub Actions secrets (RX_KEYSTORE_* env vars);
    // without them the fixed key in keystore/ is used so updates still install over older builds.
    signingConfigs {
        create("release") {
            val path = System.getenv("RX_KEYSTORE_PATH")?.takeIf { it.isNotBlank() }
            storeFile = file(path ?: "${rootDir}/keystore/debug.keystore")
            storePassword = System.getenv("RX_KEYSTORE_PASSWORD")?.takeIf { path != null } ?: "android"
            keyAlias = System.getenv("RX_KEY_ALIAS")?.takeIf { path != null } ?: "androiddebugkey"
            keyPassword = System.getenv("RX_KEY_PASSWORD")?.takeIf { path != null } ?: "android"
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
    lint {
        checkReleaseBuilds = false // the release build is not stopped by lint warnings
        abortOnError = false
    }
    packaging {
        resources.excludes += "/META-INF/{AL2.0,LGPL2.1}"
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

dependencies {
    implementation("io.livekit:livekit-android:2.29.2")

    implementation(platform("androidx.compose:compose-bom:2025.08.00"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended:1.7.8")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.9.2")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.9.2")
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    implementation("com.google.zxing:core:3.5.3")
}
