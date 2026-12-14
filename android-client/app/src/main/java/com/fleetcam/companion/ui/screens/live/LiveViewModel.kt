package com.fleetcam.companion.ui.screens.live

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.fleetcam.companion.data.model.GatewayEndpoint
import com.fleetcam.companion.data.model.LocationReport
import com.fleetcam.companion.data.model.MediaStatus
import com.fleetcam.companion.data.repo.CompanionRepository
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

enum class StreamQuality(val wire: String, val label: String) {
    MAIN("main", "HD Main"),
    SUB("sub", "Data Saver"),
}

data class LiveUiState(
    val quality: StreamQuality = StreamQuality.MAIN,
    /** True once the operator asked for a stream; UI hints use it. */
    val requested: Boolean = false,
    val intercom: Boolean = false,
    val cabinAudioMuted: Boolean = true,
    val frontFullscreen: Boolean = false,
    val cabinFullscreen: Boolean = false,
    val frontZoom: Float = 1f,
    val cabinZoom: Float = 1f,
    val message: String? = null,
    val telemetry: LocationReport? = null,
    val frontStats: MediaStatus = MediaStatus(channel = 1, label = "Front 1080p"),
    val cabinStats: MediaStatus = MediaStatus(channel = 2, label = "Cabin 720p IR"),
    val mediaServerUp: Boolean = false,
)

/**
 * Live cockpit state machine.
 *
 * The gateway does the heavy lifting (0x9101 / 0x9102); this ViewModel only
 * mirrors what the operator asked for and keeps the UI honest when the stream
 * drops — `streaming` is driven by actual media stats, not by the button press.
 */
class LiveViewModel(private val repo: CompanionRepository) : ViewModel() {

    private val _state = MutableStateFlow(LiveUiState())
    val state: StateFlow<LiveUiState> = _state.asStateFlow()

    val endpoint: StateFlow<GatewayEndpoint?> = repo.endpoint


    init {
        viewModelScope.launch {
            repo.media.collect { status ->
                _state.update { s ->
                    when (status.channel) {
                         1 -> s.copy(frontStats = status)
                        else -> s.copy(cabinStats = status)
                    }
                }
            }
        }
        viewModelScope.launch {
            repo.telemetry.collect { loc -> _state.update { it.copy(telemetry = loc) } }
        }
        // The snapshot carries media stats even before a frame arrives.
        viewModelScope.launch {
            repo.snapshot.collect { snap ->
                val front = snap.media.firstOrNull { it.channel == 1 }
                val cabin = snap.media.firstOrNull { it.channel == 2 }
                _state.update { s ->
                    s.copy(frontStats = front ?: s.frontStats, cabinStats = cabin ?: s.cabinStats)
                }
            }
        }
    }

    fun startStream() {
        viewModelScope.launch {
            val result = repo.startStream(_state.value.quality.wire)
            _state.update {
                it.copy(
                    requested = result.isSuccess || it.requested,
                    message = result.exceptionOrNull()?.message ?: "Requesting 0x9101 for both channels…",
                )
            }
        }
    }

    fun stopStream() {
        viewModelScope.launch {
            repo.stopStream(1)
            repo.stopStream(2)
            _state.update { it.copy(requested = false, message = "Streams stopped") }
        }
    }

    fun setQuality(quality: StreamQuality) {
        if (quality == _state.value.quality) return
        viewModelScope.launch {
            val result = repo.setQuality(quality.wire)
            _state.update {
                it.copy(
                    quality = quality,
                    message = result.exceptionOrNull()?.message ?: "Switched to ${quality.label} (0x9102)",
                )
            }
        }
    }

    fun toggleIntercom() {
        val next = !_state.value.intercom
        viewModelScope.launch {
            val result = repo.setIntercom(next)
            _state.update {
                it.copy(
                    intercom = next && result.isSuccess,
                    message = result.exceptionOrNull()?.message
                        ?: if (next) "Intercom open — hold the mic button to talk" else "Intercom closed",
                )
            }
        }
    }

    fun toggleCabinAudio() = _state.update { it.copy(cabinAudioMuted = !it.cabinAudioMuted) }

    fun toggleFullscreen(channel: Int) = _state.update {
        if (channel == 1) it.copy(frontFullscreen = !it.frontFullscreen, cabinFullscreen = false)
        else it.copy(cabinFullscreen = !it.cabinFullscreen, frontFullscreen = false)
    }

    fun zoomBy(channel: Int, factor: Float) = _state.update {
        if (channel == 1) it.copy(frontZoom = (it.frontZoom * factor).coerceIn(1f, 5f))
        else it.copy(cabinZoom = (it.cabinZoom * factor).coerceIn(1f, 5f))
    }

    fun resetZoom() = _state.update { it.copy(frontZoom = 1f, cabinZoom = 1f) }

    fun captureSnapshot(channel: Int) {
        viewModelScope.launch {
            val result = repo.captureSnapshot(channel)
            _state.update {
                it.copy(message = result.fold(onSuccess = { url -> "Snapshot saved on PC: $url" }, onFailure = { e -> e.message ?: "Snapshot failed" }))
            }
        }
    }

    fun consumeMessage() = _state.update { it.copy(message = null) }
}
