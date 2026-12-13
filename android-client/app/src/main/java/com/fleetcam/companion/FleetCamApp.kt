package com.fleetcam.companion

import android.app.Application
import org.koin.android.ext.koin.androidContext
import org.koin.android.ext.koin.androidLogger
import org.koin.core.context.startKoin
import org.osmdroid.config.Configuration

class FleetCamApp : Application() {
    override fun onCreate() {
        super.onCreate()

        // osmdroid needs a cache dir purely for tiles; no account or key needed.
        Configuration.getInstance().apply {
            userAgentValue = packageName
            osmdroidBasePath = cacheDir
            osmdroidTileCache = cacheDir.resolve("osmdroid")
        }

        startKoin {
            androidLogger()
            androidContext(this@FleetCamApp)
            modules(com.fleetcam.companion.di.appModules.flatten())
        }
    }
}
