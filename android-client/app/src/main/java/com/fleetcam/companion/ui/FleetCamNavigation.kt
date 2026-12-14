package com.fleetcam.companion.ui

import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Map
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.VideoLibrary
import androidx.compose.material.icons.filled.Wifi
import androidx.compose.material.icons.outlined.Map
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.VideoLibrary
import androidx.compose.material.icons.outlined.Wifi
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.unit.dp
import androidx.navigation.NavGraph.Companion.findStartDestination
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import com.fleetcam.companion.data.repo.CompanionRepository
import com.fleetcam.companion.ui.screens.live.DualCameraScreen
import com.fleetcam.companion.ui.screens.pairing.ConnectScreen
import com.fleetcam.companion.ui.screens.playback.SdPlaybackScreen
import com.fleetcam.companion.ui.screens.settings.DeviceSettingsScreen
import com.fleetcam.companion.ui.screens.track.TelemetryMapScreen
import org.koin.compose.koinInject

enum class Destination(
    val route: String,
    val label: String,
    val selectedIcon: ImageVector,
    val unselectedIcon: ImageVector,
) {
    Connect("connect", "Connect", Icons.Filled.Wifi, Icons.Outlined.Wifi),
    Live("live", "Live", Icons.Filled.VideoLibrary, Icons.Outlined.VideoLibrary),
    Track("track", "Track", Icons.Filled.Map, Icons.Outlined.Map),
    Playback("playback", "Playback", Icons.Filled.VideoLibrary, Icons.Outlined.VideoLibrary),
    Settings("settings", "Device", Icons.Filled.Settings, Icons.Outlined.Settings),
}

/**
 * Root navigation. Connect is the start destination; once paired the UI jumps
 * straight to Live so a technician never sees the pairing screen twice.
 */
@Composable
fun FleetCamNavigation(
    startDestination: String = Destination.Connect.route,
    repository: CompanionRepository = koinInject(),
) {
    val navController = rememberNavController()
    val backStackEntry by navController.currentBackStackEntryAsState()
    val currentRoute = backStackEntry?.destination?.route ?: startDestination
    val showBars = currentRoute != Destination.Connect.route

    Scaffold(
        bottomBar = {
            if (showBars) {
                NavigationBar {
                    listOf(Destination.Live, Destination.Track, Destination.Playback, Destination.Settings).forEach { dest ->
                        NavigationBarItem(
                            selected = currentRoute == dest.route,
                            onClick = {
                                navController.navigate(dest.route) {
                                    popUpTo(navController.graph.findStartDestination().id) { saveState = true }
                                    launchSingleTop = true
                                    restoreState = true
                                }
                            },
                            icon = {
                                Icon(
                                    if (currentRoute == dest.route) dest.selectedIcon else dest.unselectedIcon,
                                    contentDescription = dest.label,
                                )
                            },
                            label = { Text(dest.label) },
                        )
                    }
                }
            }
        },
    ) { padding ->
        NavHost(
            navController = navController,
            startDestination = startDestination,
            modifier = Modifier.padding(
                top = padding.calculateTopPadding(),
                bottom = if (showBars) padding.calculateBottomPadding() else 0.dp,
            ),
        ) {
            composable(Destination.Connect.route) {
                ConnectScreen(
                    onConnected = {
                        navController.navigate(Destination.Live.route) {
                            popUpTo(Destination.Connect.route) { inclusive = true }
                        }
                    },
                )
            }
            composable(Destination.Live.route) {
                DualCameraScreen(onOpenTrack = { navController.navigate(Destination.Track.route) })
            }
            composable(Destination.Track.route) { TelemetryMapScreen() }
            composable(Destination.Playback.route) { SdPlaybackScreen() }
            composable(Destination.Settings.route) { DeviceSettingsScreen() }
        }
    }
}
