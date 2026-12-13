package com.fleetcam.companion.ui.screens.playback

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.fleetcam.companion.data.model.MediaResourceItem
import com.fleetcam.companion.data.repo.CompanionRepository
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter

data class PlaybackUiState(
    val date: LocalDate = LocalDate.now(),
    val channel: Int = 1,
    val clips: List<MediaResourceItem> = emptyList(),
    val loading: Boolean = false,
    val playing: Boolean = false,
    val speed: Int = 1,
    val selected: MediaResourceItem? = null,
    val positionFraction: Float = 0f,
    val alarmOnly: Boolean = false,
    val message: String? = null,
    val downloading: Boolean = false,
    val downloadedPath: String? = null,
)

/**
 * Remote SD-card timeline.
 *
 * Flow: pick a day → `0x9205` resource query → gateway parses `0x1205` →
 * timeline is drawn from real clip boundaries (gaps are visible) → tapping a
 * clip issues `0x9201` and the stream lands on MediaMTX/M4 for playback.
 */
class PlaybackViewModel(private val repo: CompanionRepository) : ViewModel() {

    private val _state = MutableStateFlow(PlaybackUiState())
    val state: StateFlow<PlaybackUiState> = _state.asStateFlow()

    private val isoFormatter: DateTimeFormatter = DateTimeFormatter.ISO_OFFSET_DATE_TIME

    fun setDate(date: LocalDate) {
        _state.update { it.copy(date = date, clips = emptyList(), selected = null) }
        refresh()
    }

    fun setChannel(channel: Int) {
        _state.update { it.copy(channel = channel, clips = emptyList(), selected = null) }
        refresh()
    }

    fun toggleAlarmOnly() {
        _state.update { it.copy(alarmOnly = !it.alarmOnly) }
        refresh()
    }

    fun refresh() {
        viewModelScope.launch {
            _state.update { it.copy(loading = true, message = null) }
            val date = _state.value.date.toString()
            repo.resources(_state.value.channel, date, _state.value.alarmOnly)
                .onSuccess { clips ->
                    _state.update {
                        it.copy(
                            clips = clips.sortedBy { c -> c.startTime },
                            loading = false,
                            message = if (clips.isEmpty()) "No recordings on ${_state.value.date} for CH${_state.value.channel}" else "${clips.size} clips found",
                        )
                    }
                }
                .onFailure { err -> _state.update { it.copy(loading = false, message = err.message) } }
        }
    }

    fun selectClip(clip: MediaResourceItem) {
        _state.update { it.copy(selected = clip) }
    }

    fun play(clip: MediaResourceItem? = null) {
        val target = clip ?: _state.value.selected ?: _state.value.clips.firstOrNull() ?: return
        viewModelScope.launch {
            _state.update { it.copy(selected = target, playing = true, message = "Requesting playback…") }
            repo.playbackStart(_state.value.channel, target.startTime, target.endTime, _state.value.speed)
                .onSuccess { _state.update { it.copy(message = "0x9201 accepted — stream should appear") } }
                .onFailure { err -> _state.update { it.copy(playing = false, message = err.message) } }
        }
    }

    fun pause() = control("pause")
    fun resume() = control("play")
    fun stop() = control("stop")

    fun setSpeed(speed: Int) {
        viewModelScope.launch {
            _state.update { it.copy(speed = speed) }
            repo.playbackControl(_state.value.channel, "ff", speed)
                .onSuccess { _state.update { it.copy(message = "Speed ${speed}×") } }
                .onFailure { err -> _state.update { it.copy(message = err.message) } }
        }
    }

    /** Seek to a fraction of the selected clip (timeline scrub). */
    fun seekToFraction(fraction: Float) {
        val clip = _state.value.selected ?: return
        val start = parseInstant(clip.startTime) ?: return
        val end = parseInstant(clip.endTime) ?: return
        val target = start + ((end - start) * fraction.coerceIn(0f, 1f)).toLong()
        viewModelScope.launch {
            _state.update { it.copy(positionFraction = fraction) }
            repo.playbackControl(
                _state.value.channel,
                "seek",
                timeIso = Instant.ofEpochMilli(target).atZone(ZoneId.systemDefault()).format(isoFormatter),
            )
        }
    }

    private fun control(action: String) {
        viewModelScope.launch {
            repo.playbackControl(_state.value.channel, action)
                .onSuccess { _state.update { it.copy(playing = action == "play") } }
                .onFailure { err -> _state.update { it.copy(message = err.message) } }
        }
    }

    fun consumeMessage() = _state.update { it.copy(message = null) }

    private fun parseInstant(iso: String): Long? =
        runCatching { Instant.parse(iso).toEpochMilli() }
            .recoverCatching { Instant.parse(iso.replace("Z", "+00:00")).toEpochMilli() }
            .getOrNull()
}

/** Formats a clip duration as `mm:ss` for the list. */
fun MediaResourceItem.durationLabel(): String {
    val start = runCatching { Instant.parse(startTime).toEpochMilli() }.getOrDefault(0)
    val end = runCatching { Instant.parse(endTime).toEpochMilli() }.getOrDefault(0)
    val seconds = ((end - start).coerceAtLeast(0)) / 1000
    return "%d:%02d".format(seconds / 60, seconds % 60)
}

fun MediaResourceItem.startClock(): String =
    runCatching {
        Instant.parse(startTime).atZone(ZoneId.systemDefault()).format(DateTimeFormatter.ofPattern("HH:mm:ss"))
    }.getOrDefault("--:--")

fun MediaResourceItem.sizeLabel(): String {
    val mb = fileSizeBytes / 1024.0 / 1024.0
    return if (mb > 1024) "%.2f GB".format(mb / 1024) else "%.0f MB".format(mb)
}
