package com.fleetcam.companion.data.repo

import com.fleetcam.companion.data.model.AlarmEvent
import com.fleetcam.companion.data.model.DeviceSession
import com.fleetcam.companion.data.model.GatewayEndpoint
import com.fleetcam.companion.data.model.GatewaySnapshot
import com.fleetcam.companion.data.model.LocationReport
import com.fleetcam.companion.data.model.MediaResourceItem
import com.fleetcam.companion.data.model.MediaStatus
import com.fleetcam.companion.data.model.PacketTrace
import com.fleetcam.companion.data.network.CompanionApiClient
import com.fleetcam.companion.data.network.CompanionWebSocketClient
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.json.JsonObject

/**
 * Single façade over the gateway: one connection (WebSocket + REST), one
 * `endpoint` state, and command helpers that the ViewModels call.
 */
class CompanionRepository(
    private val ws: CompanionWebSocketClient,
    private val api: CompanionApiClient,
    private val settings: SettingsStore,
) {
    private val _endpoint = MutableStateFlow<GatewayEndpoint?>(null)
    val endpoint: StateFlow<GatewayEndpoint?> = _endpoint.asStateFlow()

    val connectionState: StateFlow<CompanionWebSocketClient.State> = ws.state
    val snapshot: StateFlow<GatewaySnapshot> = ws.snapshot
    val telemetry: SharedFlow<LocationReport> = ws.telemetry
    val alarms: SharedFlow<AlarmEvent> = ws.alarms
    val media: SharedFlow<MediaStatus> = ws.media
    val packets: SharedFlow<PacketTrace> = ws.packets
    val events: SharedFlow<String> = ws.events

    private val _lastError = MutableStateFlow<String?>(null)
    val lastError: StateFlow<String?> = _lastError.asStateFlow()

    suspend fun connect(target: GatewayEndpoint): Result<Unit> = runCatching {
        _endpoint.value = target
        // Validate over REST first so a wrong IP fails fast with a clear message
        // instead of an endless WebSocket retry loop.
        val snapshot = api.snapshot(target).getOrThrow()
        ws.connect(target.wsUrl, target.apiKey)
        settings.saveEndpoint(target)
        _lastError.value = null
        snapshot
        Unit
    }.onFailure { _lastError.value = it.message }

    fun disconnect() {
        ws.disconnect()
        _endpoint.value = null
    }

    suspend fun restoreLast(): GatewayEndpoint? = settings.loadEndpoint().also {
        if (it != null && it.host.isNotBlank()) {
            _endpoint.value = it
            ws.connect(it.wsUrl, it.apiKey)
        }
    }

    private fun requireEndpoint(): GatewayEndpoint =
        _endpoint.value ?: throw IllegalStateException("Pair with a PC Companion first")

    val current: GatewayEndpoint? get() = _endpoint.value

    // ---- live view ----
    suspend fun startStream(quality: String = "main") = api.startStream(requireEndpoint(), quality)
    suspend fun stopStream(channel: Int = 1) = api.stopStream(requireEndpoint(), channel)
    suspend fun setQuality(quality: String) = api.setQuality(requireEndpoint(), quality)
    suspend fun setIntercom(active: Boolean) = api.intercom(requireEndpoint(), active)

    // ---- playback ----
    suspend fun resources(channel: Int, date: String, alarmOnly: Boolean = false): Result<List<MediaResourceItem>> =
        api.resources(requireEndpoint(), channel, date, alarmOnly)

    suspend fun playbackStart(channel: Int, startIso: String, endIso: String, speed: Int = 1) =
        api.playbackStart(requireEndpoint(), channel, startIso, endIso, speed)

    suspend fun playbackControl(channel: Int, action: String, speed: Int? = null, timeIso: String? = null) =
        api.playbackControl(requireEndpoint(), channel, action, speed, timeIso)

    // ---- settings / maintenance ----
    suspend fun writeParams(params: Map<String, Any?>): Result<Unit> = api.writeParams(requireEndpoint(), params)
    suspend fun reboot(): Result<Unit> = api.reboot(requireEndpoint())
    suspend fun formatSd(): Result<Unit> = api.formatSd(requireEndpoint())
    suspend fun sendText(text: String): Result<Unit> = api.sendText(requireEndpoint(), text)
    suspend fun diagnostics(): Result<JsonObject> = api.diagnostics(requireEndpoint()).map { it.raw }
    suspend fun recordings() = api.recordings(requireEndpoint())
    suspend fun captureSnapshot(channel: Int): Result<String> = api.captureSnapshot(requireEndpoint(), channel)

    // ---- command channel (same actions the dashboard uses) ----
    suspend fun command(action: String, payload: Map<String, Any?> = emptyMap()): Result<JsonObject> =
        ws.command(action, payload)

    fun onlineDevice(): DeviceSession? = snapshot.value.onlineDevice

    fun clearError() {
        _lastError.value = null
    }
}
