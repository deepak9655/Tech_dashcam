package com.fleetcam.companion.di

import android.content.Context
import com.fleetcam.companion.data.network.CompanionApiClient
import com.fleetcam.companion.data.network.CompanionWebSocketClient
import com.fleetcam.companion.data.network.NsdDiscoveryManager
import com.fleetcam.companion.data.repo.CompanionRepository
import com.fleetcam.companion.data.repo.SettingsStore
import com.fleetcam.companion.ui.screens.live.LiveViewModel
import com.fleetcam.companion.ui.screens.pairing.PairingViewModel
import com.fleetcam.companion.ui.screens.playback.PlaybackViewModel
import com.fleetcam.companion.ui.screens.settings.DeviceSettingsViewModel
import com.fleetcam.companion.ui.screens.track.TrackViewModel
import org.koin.android.ext.koin.androidContext
import org.koin.androidx.viewmodel.dsl.viewModel
import org.koin.dsl.module

val appModule = module {
    single { SettingsStore(androidContext()) }
    single { CompanionApiClient() }
    single { CompanionWebSocketClient() }
    single { NsdDiscoveryManager(androidContext()) }
    single { CompanionRepository(ws = get(), api = get(), settings = get()) }

    viewModel { PairingViewModel(repo = get(), discovery = get(), settings = get()) }
    viewModel { LiveViewModel(repo = get()) }
    viewModel { TrackViewModel(repo = get()) }
    viewModel { PlaybackViewModel(repo = get()) }
    viewModel { DeviceSettingsViewModel(repo = get()) }
}

/** Entry point used by the Application class. */
val appModules = listOf(appModule)

@Suppress("unused")
private fun Context.unused() = Unit
