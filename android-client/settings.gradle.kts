pluginManagement {
    repositories {
        google {
            content {
                includeGroupByRegex("com\\.android.*")
                includeGroupByRegex("com\\.google.*")
                includeGroupByRegex("androidx.*")
            }
        }
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
        // WebRTC Android SDK (io.github.webrtc-sdk) and osmdroid resolve from Maven Central,
        // but JitPack is kept for optional forks.
        maven { url = uri("https://jitpack.io") }
    }
}

rootProject.name = "FleetCam Companion"
include(":app")
