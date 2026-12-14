package com.fleetcam.companion.ui.screens.live

import android.view.SurfaceView
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CameraAlt
import androidx.compose.material.icons.filled.CloseFullscreen
import androidx.compose.material.icons.filled.Fullscreen
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.MicOff
import androidx.compose.material.icons.filled.PhotoCamera
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.filled.VolumeOff
import androidx.compose.material.icons.filled.VolumeUp
import androidx.compose.material3.AssistChip
import androidx.compose.material3.AssistChipDefaults
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Snackbar
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.fleetcam.companion.data.model.MediaStatus
import com.fleetcam.companion.ui.media.RtspPlayer
import com.fleetcam.companion.ui.theme.FleetStatus
import com.fleetcam.companion.ui.theme.MonoStyle
import org.koin.androidx.compose.koinViewModel

/**
 * Live dual-camera cockpit.
 *
 * Split-screen portrait is the default; both feeds can go fullscreen
 * (landscape rotates automatically because the activity is unrestricted),
 * pinch-to-zoom on either tile, HD/Data-Saver switch, hold-to-talk intercom
 * and local snapshot / clip capture.
 */
@Composable
fun DualCameraScreen(
    viewModel: LiveViewModel = koinViewModel(),
    onOpenTrack: () -> Unit = {},
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val endpoint by viewModel.endpoint.collectAsStateWithLifecycle()
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current

    // One ExoPlayer per channel, created once and reused across recompositions.
    val frontPlayer = remember { RtspPlayer(context) }
    val cabinPlayer = remember { RtspPlayer(context) }
    var frontSurface by remember { mutableStateOf<SurfaceView?>(null) }
    var cabinSurface by remember { mutableStateOf<SurfaceView?>(null) }

    DisposableEffect(Unit) {
        onDispose {
            frontPlayer.stop()
            cabinPlayer.stop()
        }
    }

    // (Re)attach streams when the endpoint, quality or streaming flag changes.
    LaunchedEffect(endpoint?.host, state.quality, state.requested) {
        val ep = endpoint ?: return@LaunchedEffect
        if (!state.requested) {
            frontPlayer.stop()
            cabinPlayer.stop()
            return@LaunchedEffect
        }
        frontPlayer.start(ep.rtsp(1))
        cabinPlayer.start(ep.rtsp(2))
        frontSurface?.let(frontPlayer::attachSurface)
        cabinSurface?.let(cabinPlayer::attachSurface)
    }
    LaunchedEffect(frontSurface) { frontSurface?.let(frontPlayer::attachSurface) }
    LaunchedEffect(cabinSurface) { cabinSurface?.let(cabinPlayer::attachSurface) }
    LaunchedEffect(state.cabinAudioMuted) { cabinPlayer.setMuted(state.cabinAudioMuted) }

    // Pause decoding when the app goes to the background to save battery/radio.
    DisposableEffect(lifecycleOwner) {
        val observer = androidx.lifecycle.LifecycleEventObserver { _, event ->
            when (event) {
                androidx.lifecycle.Lifecycle.Event.ON_STOP -> {
                    frontPlayer.pause()
                    cabinPlayer.pause()
                }
                androidx.lifecycle.Lifecycle.Event.ON_START -> {
                    if (state.requested) {
                        frontPlayer.resume()
                        cabinPlayer.resume()
                    }
                }
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    val fullscreen = state.frontFullscreen || state.cabinFullscreen

    Box(Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize()) {
            ControlsBar(
                state = state,
                streaming = state.frontStats.publishing || state.cabinStats.publishing,
                online = endpoint != null,
                onStart = viewModel::startStream,
                onStop = viewModel::stopStream,
                onQuality = viewModel::setQuality,
            )

            if (fullscreen) {
                val channel = if (state.frontFullscreen) 1 else 2
                VideoTile(
                    channel = channel,
                    stats = if (channel == 1) state.frontStats else state.cabinStats,
                    requested = state.requested,
                    zoom = if (channel == 1) state.frontZoom else state.cabinZoom,
                    onZoom = { viewModel.zoomBy(channel, it) },
                    onDoubleTap = { viewModel.toggleFullscreen(channel) },
                    onSurface = { if (channel == 1) frontSurface = it else cabinSurface = it },
                    modifier = Modifier.fillMaxSize(),
                    fullscreen = true,
                )
            } else {
                Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp)) {
                    VideoTile(
                        channel = 1,
                        stats = state.frontStats,
                        requested = state.requested,
                        zoom = state.frontZoom,
                        onZoom = { viewModel.zoomBy(1, it) },
                        onDoubleTap = { viewModel.toggleFullscreen(1) },
                        onSurface = { frontSurface = it },
                        modifier = Modifier.fillMaxWidth().aspectRatio(16f / 9f),
                        fullscreen = false,
                    )
                    Spacer(Modifier.height(10.dp))
                    VideoTile(
                        channel = 2,
                        stats = state.cabinStats,
                        requested = state.requested,
                        zoom = state.cabinZoom,
                        onZoom = { viewModel.zoomBy(2, it) },
                        onDoubleTap = { viewModel.toggleFullscreen(2) },
                        onSurface = { cabinSurface = it },
                        modifier = Modifier.fillMaxWidth().aspectRatio(16f / 9f),
                        fullscreen = false,
                    )
                }
            }

            Spacer(Modifier.weight(1f))
            BottomBar(
                state = state,
                onIntercom = viewModel::toggleIntercom,
                onCabinAudio = viewModel::toggleCabinAudio,
                onSnapshot = { viewModel.captureSnapshot(if (state.frontFullscreen) 1 else 2) },
                onResetZoom = viewModel::resetZoom,
                onOpenTrack = onOpenTrack,
                onExitFullscreen = { viewModel.resetZoom() },
            )
        }

        AnimatedVisibility(state.message != null, modifier = Modifier.align(Alignment.BottomCenter)) {
            Snackbar(
                modifier = Modifier.padding(16.dp),
                action = {
                    androidx.compose.material3.TextButton(onClick = viewModel::consumeMessage) { Text("OK") }
                },
            ) { Text(state.message ?: "") }
        }
    }
}

@Composable
private fun ControlsBar(
    state: LiveUiState,
    streaming: Boolean,
    online: Boolean,
    onStart: () -> Unit,
    onStop: () -> Unit,
    onQuality: (StreamQuality) -> Unit,
) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.weight(1f)) {
                Box(
                    Modifier.size(8.dp).background(
                        if (streaming) FleetStatus.ok else FleetStatus.muted,
                        RoundedCornerShape(50),
                    ),
                )
                Spacer(Modifier.width(8.dp))
                Text(
                    if (streaming) "LIVE" else if (online) "READY" else "NO GATEWAY",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = if (streaming) FleetStatus.ok else FleetStatus.muted,
                )
            }
            FilledIconButton(
                onClick = if (streaming) onStop else onStart,
                modifier = Modifier.size(42.dp),
                colors = IconButtonDefaults.filledIconButtonColors(
                    containerColor = if (streaming) MaterialTheme.colorScheme.errorContainer else MaterialTheme.colorScheme.primaryContainer,
                ),
            ) {
                Icon(
                    if (streaming) Icons.Filled.Stop else Icons.Filled.PlayArrow,
                    contentDescription = if (streaming) "Stop stream" else "Start stream",
                    tint = if (streaming) MaterialTheme.colorScheme.onErrorContainer else MaterialTheme.colorScheme.onPrimaryContainer,
                )
            }
        }
        Spacer(Modifier.height(8.dp))
        SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
            StreamQuality.entries.forEachIndexed { index, q ->
                SegmentedButton(
                    selected = state.quality == q,
                    onClick = { onQuality(q) },
                    shape = SegmentedButtonDefaults.itemShape(index, StreamQuality.entries.size),
                    colors = SegmentedButtonDefaults.colors(
                        activeContainerColor = MaterialTheme.colorScheme.primaryContainer,
                    ),
                ) {
                    Text(q.label, style = MaterialTheme.typography.labelLarge)
                }
            }
        }
    }
}

@Composable
private fun VideoTile(
    channel: Int,
    stats: MediaStatus,
    requested: Boolean,
    zoom: Float,
    onZoom: (Float) -> Unit,
    onDoubleTap: () -> Unit,
    onSurface: (SurfaceView) -> Unit,
    modifier: Modifier = Modifier,
    fullscreen: Boolean,
) {
    var offset by remember { mutableStateOf(Offset.Zero) }
    val live = stats.publishing
    Surface(
        shape = RoundedCornerShape(if (fullscreen) 0.dp else 14.dp),
        color = Color.Black,
        modifier = modifier
            .clip(RoundedCornerShape(if (fullscreen) 0.dp else 14.dp))
            .pointerInput(Unit) {
                detectTransformGestures { _, pan, gestureZoom, _ ->
                    if (gestureZoom != 1f) onZoom(gestureZoom)
                    offset += pan
                }
            },
    ) {
        Box(Modifier.fillMaxSize().background(Color.Black)) {
            AndroidView(
                factory = { ctx ->
                    SurfaceView(ctx).also { view ->
                        view.setZOrderMediaOverlay(true)
                        onSurface(view)
                    }
                },
                update = { view -> onSurface(view) },
                modifier = Modifier.fillMaxSize().graphicsLayer(
                    scaleX = zoom,
                    scaleY = zoom,
                    translationX = offset.x,
                    translationY = offset.y,
                ),
            )

            // Placeholder / offline state
            if (!live) {
                Column(
                    Modifier.fillMaxSize(),
                    verticalArrangement = Arrangement.Center,
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Icon(
                        Icons.Filled.CameraAlt,
                        null,
                        tint = FleetStatus.muted,
                        modifier = Modifier.size(30.dp),
                    )
                    Spacer(Modifier.height(6.dp))
                    Text(
                        when {
                            !requested -> "Tap ▶ to request 0x9101"
                            stats.error != null -> stats.error ?: "Waiting for frames"
                            else -> "Waiting for ${if (channel == 1) "front" else "cabin"} video…"
                        },
                        color = FleetStatus.muted,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            }

            // Overlay chrome
            Row(
                Modifier.align(Alignment.TopStart).padding(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                AssistChip(
                    onClick = onDoubleTap,
                    label = {
                        Text(
                            if (channel == 1) "CH1 · FRONT" else "CH2 · CABIN IR",
                            style = MaterialTheme.typography.labelSmall,
                        )
                    },
                    colors = AssistChipDefaults.assistChipColors(
                        containerColor = Color.Black.copy(alpha = 0.55f),
                        labelColor = Color.White,
                    ),
                )
            }
            Row(Modifier.align(Alignment.TopEnd).padding(8.dp)) {
                IconButton(onClick = onDoubleTap) {
                    Icon(
                        if (fullscreen) Icons.Filled.CloseFullscreen else Icons.Filled.Fullscreen,
                        contentDescription = "Toggle fullscreen",
                        tint = Color.White,
                    )
                }
            }
            if (live) {
                Surface(
                    color = Color.Black.copy(alpha = 0.6f),
                    shape = RoundedCornerShape(6.dp),
                    modifier = Modifier.align(Alignment.BottomEnd).padding(8.dp),
                ) {
                    Text(
                        "${stats.fps.toInt()} fps · ${stats.kbps} kb/s · ${stats.codec.uppercase()}",
                        style = MonoStyle,
                        color = Color(0xFFA5F3FC),
                        modifier = Modifier.padding(horizontal = 7.dp, vertical = 3.dp),
                    )
                }
            }
            if (zoom > 1.05f) {
                Surface(
                    color = Color.Black.copy(alpha = 0.6f),
                    shape = RoundedCornerShape(6.dp),
                    modifier = Modifier.align(Alignment.BottomStart).padding(8.dp),
                ) {
                    Text("${"%.1f".format(zoom)}×", style = MonoStyle, color = Color.White, modifier = Modifier.padding(horizontal = 7.dp, vertical = 3.dp))
                }
            }
        }
    }
}

@Composable
private fun BottomBar(
    state: LiveUiState,
    onIntercom: () -> Unit,
    onCabinAudio: () -> Unit,
    onSnapshot: () -> Unit,
    onResetZoom: () -> Unit,
    onOpenTrack: () -> Unit,
    onExitFullscreen: () -> Unit,
) {
    Surface(
        color = MaterialTheme.colorScheme.surface,
        tonalElevation = 3.dp,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceEvenly,
        ) {
            ActionIcon(
                icon = if (state.intercom) Icons.Filled.Mic else Icons.Filled.MicOff,
                label = "Intercom",
                active = state.intercom,
                onClick = onIntercom,
            )
            ActionIcon(
                icon = if (state.cabinAudioMuted) Icons.Filled.VolumeOff else Icons.Filled.VolumeUp,
                label = "Cabin audio",
                active = !state.cabinAudioMuted,
                onClick = onCabinAudio,
            )
            ActionIcon(
                icon = Icons.Filled.PhotoCamera,
                label = "Snapshot",
                active = false,
                onClick = onSnapshot,
            )
            ActionIcon(
                icon = Icons.Filled.CameraAlt,
                label = "Track",
                active = false,
                onClick = onOpenTrack,
            )
            if (state.frontZoom > 1.05f || state.cabinZoom > 1.05f) {
                ActionIcon(
                    icon = Icons.Filled.CloseFullscreen,
                    label = "Reset zoom",
                    active = false,
                    onClick = { onResetZoom(); onExitFullscreen() },
                )
            }
        }
    }
}

@Composable
private fun ActionIcon(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    label: String,
    active: Boolean,
    onClick: () -> Unit,
) {
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        FilledIconButton(
            onClick = onClick,
            modifier = Modifier.size(46.dp),
            colors = IconButtonDefaults.filledIconButtonColors(
                containerColor = if (active) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.surfaceVariant,
                contentColor = if (active) MaterialTheme.colorScheme.onPrimary else MaterialTheme.colorScheme.onSurfaceVariant,
            ),
        ) {
            Icon(icon, contentDescription = label, modifier = Modifier.size(21.dp))
        }
        Spacer(Modifier.height(3.dp))
        Text(label, style = MaterialTheme.typography.labelSmall, color = FleetStatus.muted)
    }
}
