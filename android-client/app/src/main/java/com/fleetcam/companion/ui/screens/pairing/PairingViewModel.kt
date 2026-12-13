package com.fleetcam.companion.ui.screens.pairing

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.fleetcam.companion.data.model.GatewayEndpoint
import com.fleetcam.companion.data.network.NsdDiscoveryManager
import com.fleetcam.companion.data.network.QrPairingParser
import com.fleetcam.companion.data.repo.CompanionRepository
import com.fleetcam.companion.data.repo.SettingsStore
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class PairingUiState(
    val discovered: List<GatewayEndpoint> = emptyList(),
    val searching: Boolean = true,
    val connecting: GatewayEndpoint? = null,
    val connected: GatewayEndpoint? = null,
    val error: String? = null,
    val manualHost: String = "",
    val manualPort: String = "3000",
    val showScanner: Boolean = false,
    val showSmsSheet: Boolean = false,
    val smsHost: String = "",
    val smsApn: String = "internet",
    val smsLowV: String = "23.2",
    val info: String? = null,
)

/**
 * Drives the Connect screen: mDNS discovery stream + QR scan + manual entry.
 * Pairing is a single REST probe so a wrong address fails in ~1 second.
 */
class PairingViewModel(
    private val repo: CompanionRepository,
    private val discovery: NsdDiscoveryManager,
    private val settings: SettingsStore,
) : ViewModel() {

    private val _state = MutableStateFlow(PairingUiState())
    val state: StateFlow<PairingUiState> = _state.asStateFlow()

    private var discoveryJob: Job? = null

    init {
        restoreSaved()
        startDiscovery()
    }

    private fun restoreSaved() {
        viewModelScope.launch {
            settings.loadSmsPreferences().let { (host, apn, lowV) ->
                _state.update { it.copy(smsHost = host, smsApn = apn, smsLowV = lowV) }
            }
            val saved = settings.loadEndpoint()
            if (saved != null) {
                _state.update { it.copy(manualHost = saved.host, manualPort = saved.apiPort.toString()) }
            }
        }
    }

    fun startDiscovery() {
        discoveryJob?.cancel()
        _state.update { it.copy(searching = true, error = null) }
        discoveryJob = viewModelScope.launch {
            discovery.discover()
                .catch { err ->
                    _state.update { it.copy(searching = false, error = "mDNS unavailable: ${err.message}. Use QR or manual entry.") }
                }
                .collect { endpoints ->
                    _state.update { it.copy(discovered = mergeWithProbed(endpoints), searching = false) }
                }
        }
        // Belt-and-braces: also probe the well-known hotspot gateways.
        viewModelScope.launch {
            discovery.probeCommonHosts { ep ->
                _state.update { s ->
                    if (s.discovered.any { it.host == ep.host }) s
                    else s.copy(discovered = s.discovered + ep)
                }
            }
        }
    }

    private fun mergeWithProbed(found: List<GatewayEndpoint>): List<GatewayEndpoint> {
        val existing = _state.value.discovered
        return (found + existing).distinctBy { it.host }.sortedBy { it.name }
    }

    fun connect(endpoint: GatewayEndpoint) {
        viewModelScope.launch {
            _state.update { it.copy(connecting = endpoint, error = null) }
            repo.connect(endpoint)
                .onSuccess {
                    _state.update { s -> s.copy(connecting = null, connected = endpoint, error = null) }
                }
                .onFailure { err ->
                    _state.update { it.copy(connecting = null, error = err.message ?: "Could not reach that gateway") }
                }
        }
    }

    fun connectManual() {
        val host = _state.value.manualHost.trim()
        val port = _state.value.manualPort.toIntOrNull() ?: 3000
        if (host.isBlank()) {
            _state.update { it.copy(error = "Enter the PC's IP address") }
            return
        }
        connect(GatewayEndpoint(host = host, apiPort = port, source = "MANUAL"))
    }

    fun onQrScanned(raw: String) {
        when (val parsed = QrPairingParser.parse(raw)) {
            is QrPairingParser.Result.Ok -> {
                _state.update { it.copy(showScanner = false) }
                connect(parsed.endpoint)
            }
            is QrPairingParser.Result.Error -> _state.update { it.copy(error = parsed.message, showScanner = true) }
        }
    }

    fun openScanner() = _state.update { it.copy(showScanner = true, error = null) }
    fun closeScanner() = _state.update { it.copy(showScanner = false) }
    fun openSmsSheet() = _state.update { it.copy(showSmsSheet = true) }
    fun closeSmsSheet() = _state.update { it.copy(showSmsSheet = false) }

    fun setSmsHost(value: String) {
        _state.update { it.copy(smsHost = value) }
        viewModelScope.launch {
            val s = _state.value
            settings.saveSmsPreferences(value, s.smsApn, s.smsLowV)
        }
    }

    fun setSmsApn(value: String) = _state.update { it.copy(smsApn = value) }
    fun setSmsLowV(value: String) = _state.update { it.copy(smsLowV = value) }

    fun setManualHost(value: String) = _state.update { it.copy(manualHost = value) }
    fun setManualPort(value: String) = _state.update { it.copy(manualPort = value.filter { c -> c.isDigit() }) }

    fun clearError() = _state.update { it.copy(error = null, info = null) }

    fun showInfo(message: String) = _state.update { it.copy(info = message) }

    override fun onCleared() {
        discoveryJob?.cancel()
        super.onCleared()
    }
}
