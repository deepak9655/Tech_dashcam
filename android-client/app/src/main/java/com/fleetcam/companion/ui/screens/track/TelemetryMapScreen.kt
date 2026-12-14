package com.fleetcam.companion.ui.screens.track

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.GpsFixed
import androidx.compose.material.icons.filled.GpsOff
import androidx.compose.material.icons.filled.MyLocation
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.fleetcam.companion.ui.theme.FleetStatus
import com.fleetcam.companion.ui.theme.MonoStyle
import org.koin.androidx.compose.koinViewModel
import org.osmdroid.tileprovider.tilesource.TileSourceFactory
import org.osmdroid.util.GeoPoint
import org.osmdroid.views.MapView
import org.osmdroid.views.overlay.Marker
import org.osmdroid.views.overlay.Polyline
import org.osmdroid.views.overlay.mylocation.GpsMyLocationProvider
import java.util.Locale

/**
 * Live map & telemetry screen.
 *
 * osmdroid + OpenStreetMap keeps the app free of API keys and cloud accounts,
 * which matches the "zero-cloud-dependency" brief.  The vehicle marker rotates
 * with the reported heading, and the trail is drawn as a polyline.
 */
@Composable
fun TelemetryMapScreen(viewModel: TrackViewModel = koinViewModel()) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current

    val mapView = remember {
        MapView(context).apply {
            setTileSource(TileSourceFactory.MAPNIK)
            setMultiTouchControls(true)
            controller.setZoom(17.0)
            // OSM usage policy: identify the app. This is global osmdroid
            // config, not a MapView method.
            org.osmdroid.config.Configuration.getInstance().userAgentValue = context.packageName
            val provider = GpsMyLocationProvider(context)
            provider.locationSources.clear() // we only show the vehicle, not the phone
            zoomController.setVisibility(org.osmdroid.views.CustomZoomButtonsController.Visibility.NEVER)
        }
    }
    val trailOverlay = remember { Polyline(mapView).apply { outlinePaint.color = 0xFF22D3EE.toInt(); outlinePaint.strokeWidth = 8f } }
    val marker = remember { Marker(mapView).apply { setAnchor(Marker.ANCHOR_CENTER, Marker.ANCHOR_CENTER); title = "T98" } }

    DisposableEffect(Unit) {
        mapView.overlays.add(trailOverlay)
        mapView.overlays.add(marker)
        mapView.onResume()
        onDispose {
            mapView.onPause()
            mapView.onDetach()
        }
    }

    // Keep the map in sync with the latest fix.
    LaunchedEffect(state.location, state.followVehicle) {
        val loc = state.location ?: return@LaunchedEffect
        if (loc.latitude == 0.0 && loc.longitude == 0.0) return@LaunchedEffect
        val point = GeoPoint(loc.latitude, loc.longitude)
        marker.position = point
        val snippet = "%.1f km/h · %d° · ACC %s".format(Locale.US, loc.speedKmh, loc.heading, if (loc.statusFlags.accOn) "ON" else "OFF")
        marker.snippet = snippet
        marker.rotation = -loc.heading.toFloat()
        marker.icon?.setBounds(0, 0, 48, 48)
        trailOverlay.setPoints(state.trail.map { GeoPoint(it.lat, it.lon) })
        if (state.followVehicle) mapView.controller.animateTo(point)
        mapView.invalidate()
    }

    Column(Modifier.fillMaxSize()) {
        Box(Modifier.weight(1f).fillMaxWidth()) {
            AndroidView(factory = { mapView }, modifier = Modifier.fillMaxSize())

            // Follow toggle
            FilterChip(
                selected = state.followVehicle,
                onClick = viewModel::toggleFollow,
                label = { Text(if (state.followVehicle) "Following" else "Free pan") },
                leadingIcon = { Icon(Icons.Filled.MyLocation, null, modifier = Modifier.size(16.dp)) },
                modifier = Modifier.align(Alignment.TopEnd).padding(12.dp),
            )

            // Alarm toast. Note the explicit `this.` scope: inside Box we need
            // the BoxScope overload, not ColumnScope's.
            androidx.compose.animation.AnimatedVisibility(
                visible = state.latestAlarm != null,
                modifier = Modifier.align(Alignment.TopCenter).padding(12.dp),
            ) {
                val alarm = state.latestAlarm
                if (alarm != null) {
                    Surface(
                        color = when (alarm.severity) {
                            "critical" -> MaterialTheme.colorScheme.errorContainer
                            "warning" -> Color(0xFF422F00)
                            else -> MaterialTheme.colorScheme.surfaceVariant
                        },
                        shape = RoundedCornerShape(12.dp),
                    ) {
                        Row(Modifier.padding(horizontal = 12.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                            Icon(Icons.Filled.Warning, null, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(8.dp))
                            Text(alarm.label, style = MaterialTheme.typography.bodySmall)
                            Spacer(Modifier.width(8.dp))
                            IconButton(onClick = viewModel::dismissAlarm, modifier = Modifier.size(22.dp)) {
                                Text("×")
                            }
                        }
                    }
                }
            }

            if (state.location == null) {
                Surface(
                    color = MaterialTheme.colorScheme.surfaceVariant,
                    shape = RoundedCornerShape(10.dp),
                    modifier = Modifier.align(Alignment.Center),
                ) {
                    Text(
                        "Waiting for the first 0x0200 position report…",
                        modifier = Modifier.padding(14.dp),
                        style = MaterialTheme.typography.bodySmall,
                        color = FleetStatus.muted,
                    )
                }
            }
        }

        TelemetryPanel(state = state)
    }
}

@Composable
private fun TelemetryPanel(state: TrackUiState) {
    val loc = state.location
    Surface(color = MaterialTheme.colorScheme.surface, tonalElevation = 2.dp) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 12.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Icon(
                    if (loc?.statusFlags?.positioned == true) Icons.Filled.GpsFixed else Icons.Filled.GpsOff,
                    null,
                    tint = if (loc?.statusFlags?.positioned == true) FleetStatus.ok else FleetStatus.muted,
                    modifier = Modifier.size(16.dp),
                )
                Spacer(Modifier.width(6.dp))
                Text(
                    loc?.let { "%.6f, %.6f".format(Locale.US, it.latitude, it.longitude) } ?: "No fix",
                    style = MonoStyle,
                    color = FleetStatus.muted,
                    modifier = Modifier.weight(1f),
                )
                AssistChip(
                    onClick = {},
                    label = {
                        Text(
                            if (loc?.statusFlags?.accOn == true) "ACC ON" else "ACC OFF",
                            style = MaterialTheme.typography.labelSmall,
                        )
                    },
                )
            }
            Spacer(Modifier.height(10.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                MetricCard("Speed", loc?.let { "%.1f".format(Locale.US, it.speedKmh) } ?: "—", "km/h", Modifier.weight(1f))
                MetricCard("Heading", loc?.let { "${it.heading}°" } ?: "—", compass(loc?.heading), Modifier.weight(1f))
                MetricCard("Altitude", loc?.let { "${it.altitude}" } ?: "—", "m", Modifier.weight(1f))
            }
            if (loc != null && loc.alarmFlags.active().isNotEmpty()) {
                Spacer(Modifier.height(8.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    loc.alarmFlags.active().take(3).forEach { label ->
                        AssistChip(
                            onClick = {},
                            label = { Text(label, style = MaterialTheme.typography.labelSmall) },
                        )
                    }
                }
            }
            Spacer(Modifier.height(8.dp))
            Text(
                "Device ${state.device?.terminalId ?: "—"} · ${state.device?.state ?: "offline"} · ${state.trail.size} trail points",
                style = MaterialTheme.typography.bodySmall,
                color = FleetStatus.muted,
            )
        }
    }
}

@Composable
private fun MetricCard(label: String, value: String, unit: String, modifier: Modifier = Modifier) {
    Card(
        modifier = modifier,
        shape = RoundedCornerShape(12.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant),
    ) {
        Column(Modifier.padding(10.dp)) {
            Text(label.uppercase(), style = MaterialTheme.typography.labelSmall, color = FleetStatus.muted)
            Spacer(Modifier.height(2.dp))
            Row(verticalAlignment = Alignment.Bottom) {
                Text(value, style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.width(3.dp))
                Text(unit, style = MaterialTheme.typography.labelSmall, color = FleetStatus.muted)
            }
        }
    }
}

private fun compass(heading: Int?): String {
    val h = heading ?: return "—"
    val dirs = listOf("N", "NE", "E", "SE", "S", "SW", "W", "NW")
    return dirs[((h % 360) / 45).coerceIn(0, 7)]
}
