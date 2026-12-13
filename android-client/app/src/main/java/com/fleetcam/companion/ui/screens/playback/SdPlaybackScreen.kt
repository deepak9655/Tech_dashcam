package com.fleetcam.companion.ui.screens.playback

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.ui.input.pointer.pointerInput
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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CalendarMonth
import androidx.compose.material.icons.filled.FastForward
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DatePicker
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Slider
import androidx.compose.material3.Snackbar
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.fleetcam.companion.data.model.MediaResourceItem
import com.fleetcam.companion.ui.theme.FleetStatus
import com.fleetcam.companion.ui.theme.MonoStyle
import org.koin.androidx.compose.koinViewModel
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/**
 * Remote microSD timeline + clip downloader.
 *
 * The 24-hour bar is drawn from the *real* clip boundaries returned by the
 * dashcam, so unrecorded gaps (parking, ignition off) are visible instead of a
 * fake continuous bar.  Alarm clips are highlighted red.
 */
@Composable
fun SdPlaybackScreen(viewModel: PlaybackViewModel = koinViewModel()) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    var showDatePicker by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        if (state.clips.isEmpty()) viewModel.refresh()
    }

    Column(Modifier.fillMaxSize().padding(horizontal = 14.dp)) {
        Spacer(Modifier.height(10.dp))

        // Header: date + channel
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = MaterialTheme.colorScheme.surfaceVariant,
                modifier = Modifier.clickable { showDatePicker = true },
            ) {
                Row(Modifier.padding(horizontal = 12.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Filled.CalendarMonth, null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(6.dp))
                    Text(
                        state.date.format(DateTimeFormatter.ofPattern("EEE d MMM yyyy")),
                        style = MaterialTheme.typography.labelLarge,
                    )
                }
            }
            Spacer(Modifier.weight(1f))
            IconButton(onClick = viewModel::refresh) {
                if (state.loading) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                else Icon(Icons.Filled.Refresh, "Refresh")
            }
        }

        Spacer(Modifier.height(6.dp))
        SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
            listOf(1 to "CH1 Front", 2 to "CH2 Cabin").forEachIndexed { index, (ch, label) ->
                SegmentedButton(
                    selected = state.channel == ch,
                    onClick = { viewModel.setChannel(ch) },
                    shape = SegmentedButtonDefaults.itemShape(index, 2),
                ) { Text(label, style = MaterialTheme.typography.labelMedium) }
            }
        }

        Spacer(Modifier.height(10.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            FilterChip(
                selected = state.alarmOnly,
                onClick = viewModel::toggleAlarmOnly,
                label = { Text("Alarm clips only", style = MaterialTheme.typography.labelSmall) },
            )
            Spacer(Modifier.width(8.dp))
            Text(
                "${state.clips.size} clips · ${state.clips.sumOf { it.fileSizeBytes }.sizeLabelShort()}",
                style = MaterialTheme.typography.bodySmall,
                color = FleetStatus.muted,
            )
        }

        Spacer(Modifier.height(10.dp))
        TimelineBar(
            clips = state.clips,
            date = state.date,
            selected = state.selected,
            onSelect = viewModel::selectClip,
        )

        Spacer(Modifier.height(14.dp))
        TransportBar(state = state, viewModel = viewModel)

        Spacer(Modifier.height(10.dp))
        if (state.selected != null) {
            val clip = state.selected!!
            Surface(
                color = MaterialTheme.colorScheme.surfaceVariant,
                shape = RoundedCornerShape(10.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(Modifier.padding(12.dp)) {
                    Text(
                        "${clip.startClock()} → ${clip.endClock()}  ·  ${clip.durationLabel()}  ·  ${clip.sizeLabel()}",
                        style = MonoStyle,
                    )
                    Spacer(Modifier.height(6.dp))
                    Slider(
                        value = state.positionFraction,
                        onValueChange = { viewModel.seekToFraction(it) },
                    )
                    Row {
                        TextButton(onClick = { viewModel.play(clip) }) { Text("Play this clip") }
                        Spacer(Modifier.weight(1f))
                        TextButton(onClick = { viewModel.seekToFraction(0f) }) { Text("Rewind") }
                    }
                }
            }
        }

        Spacer(Modifier.height(8.dp))
        LazyColumn(
            Modifier.fillMaxWidth().weight(1f),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            items(state.clips, key = { it.startTime + it.channel }) { clip ->
                ClipRow(
                    clip = clip,
                    selected = state.selected?.startTime == clip.startTime,
                    onClick = { viewModel.selectClip(clip); viewModel.play(clip) },
                )
            }
        }
    }

    if (state.message != null) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.BottomCenter) {
            Snackbar(
                modifier = Modifier.padding(14.dp),
                action = { TextButton(onClick = viewModel::consumeMessage) { Text("OK") } },
            ) { Text(state.message ?: "") }
        }
    }

    if (showDatePicker) {
        val pickerState = rememberDatePickerState(
            initialSelectedDateMillis = state.date.atStartOfDay(ZoneId.systemDefault()).toInstant().toEpochMilli(),
        )
        DatePickerDialog(
            onDismissRequest = { showDatePicker = false },
            confirmButton = {
                TextButton(onClick = {
                    pickerState.selectedDateMillis?.let { millis ->
                        viewModel.setDate(Instant.ofEpochMilli(millis).atZone(ZoneId.systemDefault()).toLocalDate())
                    }
                    showDatePicker = false
                }) { Text("Load") }
            },
            dismissButton = { TextButton(onClick = { showDatePicker = false }) { Text("Cancel") } },
        ) {
            DatePicker(state = pickerState)
        }
    }
}

@Composable
private fun TimelineBar(
    clips: List<MediaResourceItem>,
    date: LocalDate,
    selected: MediaResourceItem?,
    onSelect: (MediaResourceItem) -> Unit,
) {
    val dayStart = date.atStartOfDay(ZoneId.systemDefault()).toInstant().toEpochMilli()
    val dayMs = 86_400_000.0
    val track = MaterialTheme.colorScheme.surfaceVariant
    val clipColor = MaterialTheme.colorScheme.primary
    val alarmColor = MaterialTheme.colorScheme.error
    val selectedColor = Color(0xFFA5F3FC)

    Column {
        Box(Modifier.fillMaxWidth().height(52.dp).background(track, RoundedCornerShape(8.dp))) {
            Canvas(Modifier.fillMaxSize()) {
                val h = size.height * 0.56f
                val top = (size.height - h) / 2f
                clips.forEach { clip ->
                    val s = runCatching { Instant.parse(clip.startTime).toEpochMilli() }.getOrDefault(dayStart)
                    val e = runCatching { Instant.parse(clip.endTime).toEpochMilli() }.getOrDefault(dayStart)
                    val left = (((s - dayStart) / dayMs).toFloat().coerceIn(0f, 1f)) * size.width
                    val right = (((e - dayStart) / dayMs).toFloat().coerceIn(0f, 1f)) * size.width
                    val width = (right - left).coerceAtLeast(1.5f)
                    drawRect(
                        color = when {
                            selected?.startTime == clip.startTime -> selectedColor
                            clip.hasAlarm -> alarmColor
                            else -> clipColor
                        },
                        topLeft = Offset(left, top),
                        size = Size(width, h),
                    )
                }
                // Hour grid
                for (hour in 1..23) {
                    val x = size.width * hour / 24f
                    drawLine(Color.White.copy(alpha = 0.06f), Offset(x, 0f), Offset(x, size.height), strokeWidth = 1f)
                }
            }
            // Tap-to-select: map the x position onto the day, then pick the clip
            // containing that moment (or the nearest one that started before it).
            Box(
                Modifier.fillMaxSize().pointerInput(clips, dayStart) {
                    detectTapGestures { offset ->
                        if (clips.isEmpty()) return@detectTapGestures
                        val t = dayStart + (offset.x / size.width.toFloat()) * dayMs
                        // Explicit local + explicit type: the nested runCatching
                        // inside a lambda chain defeats inference otherwise.
                        val hit: MediaResourceItem? = clips.firstOrNull { clip ->
                            val start = clipStart(clip)
                            val end = clipEnd(clip)
                            t in start..end
                        } ?: clips.minByOrNull { clip ->
                            kotlin.math.abs(clipStart(clip) - t)
                        }
                        if (hit != null) onSelect(hit)
                    }
                },
            )
        }
        Row(Modifier.fillMaxWidth().padding(top = 3.dp), horizontalArrangement = Arrangement.SpaceBetween) {
            listOf("00", "06", "12", "18", "24").forEach {
                Text(it, style = MaterialTheme.typography.labelSmall, color = FleetStatus.muted)
            }
        }
        if (clips.isNotEmpty()) {
            Row(Modifier.fillMaxWidth().padding(top = 4.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                clips.forEach { clip ->
                    Surface(
                        shape = RoundedCornerShape(6.dp),
                        color = if (clip.hasAlarm) MaterialTheme.colorScheme.errorContainer else MaterialTheme.colorScheme.surfaceVariant,
                        modifier = Modifier.clickable { onSelect(clip) },
                    ) {
                        Text(
                            clip.startClock(),
                            style = MaterialTheme.typography.labelSmall,
                            modifier = Modifier.padding(horizontal = 5.dp, vertical = 2.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun TransportBar(state: PlaybackUiState, viewModel: PlaybackViewModel) {
    Row(
        Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        FilledIconButton(onClick = { if (state.playing) viewModel.pause() else viewModel.resume() }) {
            Icon(if (state.playing) Icons.Filled.Pause else Icons.Filled.PlayArrow, contentDescription = "Play/Pause")
        }
        FilledIconButton(onClick = viewModel::stop) {
            Icon(Icons.Filled.Stop, contentDescription = "Stop")
        }
        Spacer(Modifier.weight(1f))
        listOf(1, 2, 4, 8).forEach { speed ->
            FilterChip(
                selected = state.speed == speed,
                onClick = { viewModel.setSpeed(speed) },
                label = { Text("${speed}×", style = MaterialTheme.typography.labelSmall) },
            )
        }
    }
}

@Composable
private fun ClipRow(clip: MediaResourceItem, selected: Boolean, onClick: () -> Unit) {
    Card(
        shape = RoundedCornerShape(10.dp),
        colors = CardDefaults.cardColors(
            containerColor = if (selected) MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surfaceVariant,
        ),
        modifier = Modifier.fillMaxWidth().clickable(onClick = onClick),
    ) {
        Row(Modifier.padding(horizontal = 12.dp, vertical = 9.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(
                if (clip.hasAlarm) Icons.Filled.FastForward else Icons.Filled.PlayArrow,
                null,
                tint = if (clip.hasAlarm) MaterialTheme.colorScheme.error else FleetStatus.muted,
                modifier = Modifier.size(17.dp),
            )
            Spacer(Modifier.width(10.dp))
            Column(Modifier.weight(1f)) {
                Text("${clip.startClock()} – ${clip.endClock()}", style = MonoStyle, fontWeight = FontWeight.Medium)
                Text(
                    "${clip.durationLabel()} · ${clip.sizeLabel()}${if (clip.hasAlarm) " · ALARM" else ""}",
                    style = MaterialTheme.typography.labelSmall,
                    color = FleetStatus.muted,
                )
            }
        }
    }
}

private fun Long.sizeLabelShort(): String =
    if (this > 1024L * 1024 * 1024) "%.1f GB".format(this / 1024.0 / 1024 / 1024)
    else "%.0f MB".format(this / 1024.0 / 1024)

private fun MediaResourceItem.endClock(): String =
    runCatching {
        Instant.parse(endTime).atZone(ZoneId.systemDefault()).format(DateTimeFormatter.ofPattern("HH:mm:ss"))
    }.getOrDefault("--:--")

/** Epoch millis for a clip's start, or 0 when the gateway timestamp is unparsable. */
private fun clipStart(clip: MediaResourceItem): Long =
    runCatching { Instant.parse(clip.startTime).toEpochMilli() }.getOrDefault(0L)

/** Epoch millis for a clip's end, or 0 when the gateway timestamp is unparsable. */
private fun clipEnd(clip: MediaResourceItem): Long =
    runCatching { Instant.parse(clip.endTime).toEpochMilli() }.getOrDefault(0L)
