package com.fleetcam.companion.data.network

import android.util.Log
import com.fleetcam.companion.data.model.AlarmEvent
import com.fleetcam.companion.data.model.DeviceSession
import com.fleetcam.companion.data.model.FleetJson
import com.fleetcam.companion.data.model.GatewaySnapshot
import com.fleetcam.companion.data.model.LocationReport
import com.fleetcam.companion.data.model.MediaStatus
import com.fleetcam.companion.data.model.MediaResourceItem
import com.fleetcam.companion.data.model.PacketTrace
import com.fleetcam.companion.data.model.ResourceSnapshot
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.UUID
import java.util.concurrent.TimeUnit

/**
 * Persistent WebSocket to the PC gateway.
 *
 * Design notes:
 *  * One socket carries everything (telemetry, alarms, media stats, command
 *    acks) so a phone on a 4G hotspot does not open five connections.
 *  * Reconnects with exponential backoff + jitter and re-authenticates by
 *    re-sending `resync`, which makes the UI recover from a sleeping phone.
 *  * Commands are fire-and-forget with a correlation id; the awaiting coroutine
 *    is resumed by [awaitAck] so callers can use suspend-style calls.
 */
class CompanionWebSocketClient(
    private val client: OkHttpClient = defaultClient(),
) {
    enum class State { IDLE, CONNECTING, CONNECTED, RECONNECTING, DISCONNECTED }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var socket: WebSocket? = null
    private var url: String = ""
    private var apiKey: String? = null
    private var reconnectJob: Job? = null
    private var attempt = 0
    private var manualClose = false

    private val _state = MutableStateFlow(State.IDLE)
    val state: StateFlow<State> = _state.asStateFlow()

    private val _snapshot = MutableStateFlow(GatewaySnapshot())
    val snapshot: StateFlow<GatewaySnapshot> = _snapshot.asStateFlow()

    private val _telemetry = MutableSharedFlow<LocationReport>(replay = 1, extraBufferCapacity = 32)
    val telemetry: SharedFlow<LocationReport> = _telemetry.asSharedFlow()

    private val _alarms = MutableSharedFlow<AlarmEvent>(extraBufferCapacity = 32)
    val alarms: SharedFlow<AlarmEvent> = _alarms.asSharedFlow()

    private val _media = MutableSharedFlow<MediaStatus>(extraBufferCapacity = 64)
    val media: SharedFlow<MediaStatus> = _media.asSharedFlow()

    private val _packets = MutableSharedFlow<PacketTrace>(extraBufferCapacity = 256)
    val packets: SharedFlow<PacketTrace> = _packets.asSharedFlow()

    private val _resources = MutableSharedFlow<ResourceSnapshot>(extraBufferCapacity = 8)
    val resources: SharedFlow<ResourceSnapshot> = _resources.asSharedFlow()

    private val _events = MutableSharedFlow<String>(extraBufferCapacity = 128)
    /** Raw event names — used for toasts and debugging. */
    val events: SharedFlow<String> = _events.asSharedFlow()

    private val pending = mutableMapOf<String, (Result<JsonObject>) -> Unit>()

    fun connect(url: String, apiKey: String?) {
        if (this.url == url && _state.value == State.CONNECTED) return
        this.url = url
        this.apiKey = apiKey
        manualClose = false
        attempt = 0
        open()
    }

    private fun open() {
        closeSocket()
        _state.value = if (attempt == 0) State.CONNECTING else State.RECONNECTING
        val request = Request.Builder()
            .url(url)
            .apply { apiKey?.let { addHeader("X-Api-Key", it) } }
            .build()
        socket = client.newWebSocket(request, listener)
    }

    private fun closeSocket() {
        socket?.close(1000, "client reconnect")
        socket = null
    }

    private val listener = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            attempt = 0
            _state.value = State.CONNECTED
            Log.i(TAG, "connected to $url")
            webSocket.send(buildJsonObject { put("type", "resync") }.toString())
            startHeartbeat(webSocket)
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            runCatching { handleMessage(text) }
                .onFailure { Log.w(TAG, "bad envelope: ${it.message}") }
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            Log.w(TAG, "socket failure: ${t.message} (http ${response?.code})")
            _state.value = State.RECONNECTING
            scheduleReconnect()
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            Log.i(TAG, "socket closed ($code) $reason")
            _state.value = State.DISCONNECTED
            if (!manualClose) scheduleReconnect()
        }
    }

    private fun scheduleReconnect() {
        if (manualClose) return
        reconnectJob?.cancel()
        reconnectJob = scope.launch {
            attempt++
            val delayMs = backoffMs(attempt)
            Log.i(TAG, "reconnecting in ${delayMs}ms (attempt $attempt)")
            delay(delayMs)
            open()
        }
    }

    private fun backoffMs(attempt: Int): Long {
        val base = minOf(30_000L, 500L * (1L shl minOf(attempt, 6)))
        val jitter = (base * 0.2 * Math.random()).toLong()
        return base + jitter
    }

    private var heartbeat: Job? = null
    private fun startHeartbeat(ws: WebSocket) {
        heartbeat?.cancel()
        heartbeat = scope.launch {
            while (true) {
                delay(25_000)
                ws.send(buildJsonObject { put("type", "ping") }.toString())
            }
        }
    }

    private fun handleMessage(text: String) {
        val root = FleetJson.parseToJsonElement(text).jsonObject
        when (root["type"]?.jsonPrimitive?.content) {
            "snapshot" -> {
                val snap = FleetJson.decodeFromJsonElement(GatewaySnapshot.serializer(), root.getValue("data"))
                _snapshot.value = snap
            }
            "hello" -> _events.tryEmit("gateway:hello")
            "ack" -> {
                val id = root["id"]?.jsonPrimitive?.contentOrNull
                val data = root["data"]?.jsonObject ?: JsonObject(emptyMap())
                id?.let { pending.remove(it)?.invoke(Result.success(data)) }
            }
            "error" -> {
                val id = root["id"]?.jsonPrimitive?.contentOrNull
                val message = root["message"]?.jsonPrimitive?.contentOrNull ?: "unknown error"
                if (id != null) pending.remove(id)?.invoke(Result.failure(IllegalStateException(message)))
                else _events.tryEmit("error:$message")
            }
            "event" -> handleEvent(root)
            "pong" -> Unit
        }
    }

    private fun handleEvent(root: JsonObject) {
        val name = root["event"]?.jsonPrimitive?.contentOrNull ?: return
        val data = root["data"]
        _events.tryEmit(name)
        when (name) {
            "telemetry" -> data?.jsonObject?.get("location")?.let {
                _telemetry.tryEmit(FleetJson.decodeFromJsonElement(LocationReport.serializer(), it))
            }
            "alarm" -> data?.let {
                _alarms.tryEmit(FleetJson.decodeFromJsonElement(AlarmEvent.serializer(), it))
            }
            "media:live" -> data?.let {
                _media.tryEmit(FleetJson.decodeFromJsonElement(MediaStatus.serializer(), it))
            }
            "media:status" -> data?.let {
                _media.tryEmit(FleetJson.decodeFromJsonElement(MediaStatus.serializer(), it))
            }
            "packet" -> data?.let {
                _packets.tryEmit(FleetJson.decodeFromJsonElement(PacketTrace.serializer(), it))
            }
            "resource:list" -> data?.let {
                _resources.tryEmit(FleetJson.decodeFromJsonElement(ResourceSnapshot.serializer(), it))
            }
            "device:online", "device:offline", "device:changed" -> {
                // Cheap partial refresh: the snapshot handler will follow.
                requestSnapshot()
            }
        }
    }

    fun requestSnapshot() {
        socket?.send(buildJsonObject { put("type", "resync") }.toString())
    }

    /**
     * Sends a command and returns its ack payload.
     * `suspend` so ViewModels can simply `runCatching { client.command(...) }`.
     */
    suspend fun command(
        action: String,
        payload: Map<String, Any?> = emptyMap(),
        timeoutMs: Long = 10_000,
    ): Result<JsonObject> = kotlinx.coroutines.suspendCancellableCoroutine<Result<JsonObject>> { cont ->
        val ws = socket
        if (ws == null || _state.value != State.CONNECTED) {
            cont.resumeWith(Result.failure(IllegalStateException("Gateway not connected")))
            return@suspendCancellableCoroutine
        }
        val id = UUID.randomUUID().toString()
        // The continuation's value type is Result<JsonObject>, so every resume
        // wraps once. The awaited value is then the Result itself.
        pending[id] = { result ->
            if (cont.isActive) cont.resumeWith(Result.success(result))
        }
        val envelope = buildJsonObject {
            put("type", "command")
            put("id", id)
            put("action", action)
            put("payload", FleetJson.encodeToJsonElement(JsonObject.serializer(), toJson(payload)))
        }
        ws.send(envelope.toString())
        scope.launch {
            delay(timeoutMs)
            pending.remove(id)?.invoke(Result.failure(IllegalStateException("'$action' timed out")))
        }
    }

    private fun toJson(payload: Map<String, Any?>): JsonObject = buildJsonObject {
        payload.forEach { (k, v) ->
            when (v) {
                null -> Unit
                is String -> put(k, v)
                is Number -> put(k, v.toDouble())
                is Boolean -> put(k, v)
                else -> put(k, v.toString())
            }
        }
    }

    fun disconnect() {
        manualClose = true
        heartbeat?.cancel()
        reconnectJob?.cancel()
        closeSocket()
        _state.value = State.DISCONNECTED
    }

    companion object {
        private const val TAG = "CompanionWs"

        fun defaultClient(): OkHttpClient = OkHttpClient.Builder()
            .pingInterval(20, TimeUnit.SECONDS) // keeps NAT mappings alive on 4G
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS) // sockets are long-lived
            .retryOnConnectionFailure(true)
            .build()
    }
}
