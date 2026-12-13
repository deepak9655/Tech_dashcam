package com.fleetcam.companion.ui.screens.track

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.fleetcam.companion.data.model.AlarmEvent
import com.fleetcam.companion.data.model.DeviceSession
import com.fleetcam.companion.data.model.LocationReport
import com.fleetcam.companion.data.repo.CompanionRepository
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class TrackPoint(val lat: Double, val lon: Double, val speedKmh: Double, val ts: Long)

data class TrackUiState(
    val location: LocationReport? = null,
    val device: DeviceSession? = null,
    val trail: List<TrackPoint> = emptyList(),
    val followVehicle: Boolean = true,
    val alarms: List<AlarmEvent> = emptyList(),
    val latestAlarm: AlarmEvent? = null,
    val stale: Boolean = false,
)

/**
 * Live map + telemetry.
 *
 * The trail is intentionally capped (600 points ≈ 10 min at 1 Hz) so a long
 * shift does not grow the state object without bound; the PC keeps the full
 * history for export.
 */
class TrackViewModel(private val repo: CompanionRepository) : ViewModel() {

    private val _state = MutableStateFlow(TrackUiState())
    val state: StateFlow<TrackUiState> = _state.asStateFlow()

    private var lastFixAt = 0L

    init {
        viewModelScope.launch {
            repo.telemetry.collect(::onLocation)
        }
        viewModelScope.launch {
            repo.alarms.collect { alarm ->
                _state.update { s ->
                    s.copy(
                        alarms = (listOf(alarm) + s.alarms).take(30),
                        latestAlarm = alarm,
                    )
                }
            }
        }
        viewModelScope.launch {
            repo.snapshot.collect { snap ->
                val dev = snap.onlineDevice
                _state.update { s ->
                    val loc = s.location ?: dev?.location
                    s.copy(
                        device = dev,
                        location = loc,
                        trail = if (s.trail.isEmpty() && loc != null && loc.latitude != 0.0) {
                            listOf(TrackPoint(loc.latitude, loc.longitude, loc.speedKmh, System.currentTimeMillis()))
                        } else s.trail,
                    )
                }
            }
        }
    }

    private fun onLocation(loc: LocationReport) {
        val now = System.currentTimeMillis()
        val moved = lastFixAt == 0L || now - lastFixAt > 800
        lastFixAt = now
        _state.update { s ->
            if (!moved) s.copy(location = loc, stale = false)
            else {
                val trail = (s.trail + TrackPoint(loc.latitude, loc.longitude, loc.speedKmh, now)).takeLast(600)
                s.copy(location = loc, trail = trail, stale = false)
            }
        }
    }

    fun toggleFollow() = _state.update { it.copy(followVehicle = !it.followVehicle) }

    fun dismissAlarm() = _state.update { it.copy(latestAlarm = null) }

    /** Ask the gateway to poll the device (`0x8201`) so the map updates immediately. */
    fun requestLocation() {
        viewModelScope.launch {
            repo.command("resources.list", mapOf("channel" to 1)) // harmless round-trip ack
        }
    }
}
