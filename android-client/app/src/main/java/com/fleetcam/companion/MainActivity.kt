package com.fleetcam.companion

import android.Manifest
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.lifecycle.lifecycleScope
import com.fleetcam.companion.data.repo.CompanionRepository
import com.fleetcam.companion.ui.Destination
import com.fleetcam.companion.ui.FleetCamNavigation
import com.fleetcam.companion.ui.theme.FleetCamTheme
import kotlinx.coroutines.launch
import org.koin.android.ext.android.inject

/**
 * Single-activity Compose host.
 *
 * `configChanges` in the manifest lets landscape fullscreen work without
 * recreating the activity (and therefore without tearing down the RTSP
 * sessions), and edge-to-edge keeps the video tiles flush with the screen.
 */
class MainActivity : ComponentActivity() {

    private val repository: CompanionRepository by inject()

    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) { /* results are surfaced by the Compose permission state */ }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)

        permissionLauncher.launch(
            arrayOf(
                Manifest.permission.CAMERA,
                Manifest.permission.INTERNET,
                Manifest.permission.ACCESS_NETWORK_STATE,
                Manifest.permission.ACCESS_WIFI_STATE,
                Manifest.permission.CHANGE_WIFI_MULTICAST_STATE,
            ),
        )

        setContent {
            FleetCamTheme {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    var startRoute by remember { mutableStateOf<String?>(null) }

                    // Restore the last paired gateway; if it is still reachable we
                    // skip pairing entirely.
                    LaunchedEffect(Unit) {
                        val saved = repository.restoreLast()
                        startRoute = if (saved != null && saved.host.isNotBlank()) {
                            Destination.Live.route
                        } else {
                            Destination.Connect.route
                        }
                    }

                    startRoute?.let { route ->
                        FleetCamNavigation(startDestination = route, repository = repository)
                    }
                }
            }
        }
    }

    override fun onDestroy() {
        // Do not leave a WebSocket open when the task is killed.
        lifecycleScope.launch { repository.disconnect() }
        super.onDestroy()
    }
}
