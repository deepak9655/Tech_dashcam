package com.fleetcam.companion.ui.screens.settings

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.fleetcam.companion.data.model.DeviceSession
import com.fleetcam.companion.data.model.ParamSnapshot
import com.fleetcam.companion.data.repo.CompanionRepository
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject

data class DeviceSettingsUiState(
    val device: DeviceSession? = null,
    val params: ParamSnapshot = ParamSnapshot(),
    val diag: JsonObject? = null,
    val busy: Boolean = false,
    val message: String? = null,
    // editable fields (seeded from the device snapshot)
    val apn: String = "",
    val serverHost: String = "",
    val serverPort: String = "",
    val heartbeatSeconds: String = "",
    val lowVoltage: String = "",
    val busVoltage: String = "12V",
)

/**
 * Device health & diagnostics.
 *
 * Parameter writes go over TCP (`0x8103`) — no SMS credits burned once the
 * device is online. Every destructive action is double-confirmed in the UI.
 */
class DeviceSettingsViewModel(private val repo: CompanionRepository) : ViewModel() {

    private val _state = MutableStateFlow(DeviceSettingsUiState())
    val state: StateFlow<DeviceSettingsUiState> = _state.asStateFlow()

    init {
        viewModelScope.launch {
            repo.snapshot.collect { snap ->
                val dev = snap.onlineDevice
                if (dev == null) {
                    _state.update { it.copy(device = null) }
                    return@collect
                }
                val params = dev.params ?: ParamSnapshot()
                _state.update { current ->
                    // Don't clobber fields the technician is actively editing.
                    val editing = current.apn.isNotBlank() || current.serverHost.isNotBlank()
                    current.copy(
                        device = dev,
                        params = params,
                        apn = if (editing) current.apn else params.apn.orEmpty(),
                        serverHost = if (editing) current.serverHost else params.mainServerHost.orEmpty(),
                        serverPort = if (editing) current.serverPort else params.mainServerTcpPort?.toString().orEmpty(),
                        heartbeatSeconds = if (editing) current.heartbeatSeconds else params.heartbeatInterval?.toString().orEmpty(),
                        lowVoltage = if (editing) current.lowVoltage else params.lowVoltageThreshold?.let { "%.1f".format(it) }.orEmpty(),
                        busVoltage = if ((dev.params?.lowVoltageThreshold ?: 0.0) > 18.0) "24V" else current.busVoltage,
                    )
                }
            }
        }
    }

    fun setApn(v: String) = _state.update { it.copy(apn = v) }
    fun setServerHost(v: String) = _state.update { it.copy(serverHost = v) }
    fun setServerPort(v: String) = _state.update { it.copy(serverPort = v.filter(Char::isDigit)) }
    fun setHeartbeat(v: String) = _state.update { it.copy(heartbeatSeconds = v.filter(Char::isDigit)) }
    fun setLowVoltage(v: String) = _state.update { it.copy(lowVoltage = v.filter { c -> c.isDigit() || c == '.' }) }
    fun setBusVoltage(v: String) = _state.update { it.copy(busVoltage = v) }

    /** Applies the sensible cutoff for the selected bus voltage. */
    fun applyBusPreset() {
        val volts = if (_state.value.busVoltage == "24V") 23.2 else 11.6
        _state.update { it.copy(lowVoltage = "%.1f".format(volts)) }
    }

    fun saveParams() {
        val s = _state.value
        val payload = buildMap<String, Any?> {
            s.apn.takeIf { it.isNotBlank() }?.let { put("apn", it) }
            s.serverHost.takeIf { it.isNotBlank() }?.let { put("serverHost", it) }
            s.serverPort.toIntOrNull()?.let { put("serverPort", it) }
            s.heartbeatSeconds.toIntOrNull()?.let { put("heartbeatInterval", it) }
            s.lowVoltage.toDoubleOrNull()?.let { put("lowVoltage", it) }
        }
        if (payload.isEmpty()) {
            _state.update { it.copy(message = "Nothing to apply") }
            return
        }
        viewModelScope.launch {
            _state.update { it.copy(busy = true, message = null) }
            repo.writeParams(payload)
                .onSuccess { _state.update { it.copy(busy = false, message = "0x8103 applied (${payload.size} params)") } }
                .onFailure { e -> _state.update { it.copy(busy = false, message = e.message) } }
        }
    }

    fun runDiagnostics() {
        viewModelScope.launch {
            _state.update { it.copy(busy = true) }
            repo.diagnostics()
                .onSuccess { diag -> _state.update { it.copy(busy = false, diag = diag, message = "Diagnostics updated") } }
                .onFailure { e -> _state.update { it.copy(busy = false, message = e.message) } }
        }
    }

    fun reboot() {
        viewModelScope.launch {
            _state.update { it.copy(busy = true) }
            repo.reboot().onSuccess { _state.update { it.copy(busy = false, message = "Reboot (0x8105) sent — device returns in ~40s") } }
                .onFailure { e -> _state.update { it.copy(busy = false, message = e.message) } }
        }
    }

    fun formatSd() {
        viewModelScope.launch {
            _state.update { it.copy(busy = true) }
            repo.formatSd().onSuccess { _state.update { it.copy(busy = false, message = "Format queued — SD is offline for ~60s") } }
                .onFailure { e -> _state.update { it.copy(busy = false, message = e.message) } }
        }
    }

    fun sendText(text: String) {
        viewModelScope.launch {
            repo.sendText(text).onSuccess { _state.update { it.copy(message = "0x8300 dispatched") } }
                .onFailure { e -> _state.update { it.copy(message = e.message) } }
        }
    }

    fun consumeMessage() = _state.update { it.copy(message = null) }
}
