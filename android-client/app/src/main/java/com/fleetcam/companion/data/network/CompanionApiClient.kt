package com.fleetcam.companion.data.network

import android.util.Log
import com.fleetcam.companion.data.model.DeviceSession
import com.fleetcam.companion.data.model.FleetJson
import com.fleetcam.companion.data.model.GatewaySnapshot
import com.fleetcam.companion.data.model.MediaResourceItem
import com.fleetcam.companion.data.model.PairingPayload
import com.fleetcam.companion.data.model.RecordingInfo
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.util.concurrent.TimeUnit

/**
 * Thin REST client for the companion gateway.
 *
 * Only the calls that need request/response semantics live here; everything
 * push-based comes over [CompanionWebSocketClient].  All methods are `suspend`
 * and return [Result] so the UI layer never sees an exception.
 */
class CompanionApiClient(
    private val client: OkHttpClient = defaultClient(),
) {
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    data class Diagnostics(val terminalId: String?, val online: Boolean, val raw: JsonObject)

    suspend fun snapshot(endpoint: com.fleetcam.companion.data.model.GatewayEndpoint): Result<GatewaySnapshot> = wrap {
        val root = getJson(endpoint, "/api/snapshot")
        FleetJson.decodeFromJsonElement(GatewaySnapshot.serializer(), root.getValue("snapshot"))
    }

    suspend fun pairing(endpoint: com.fleetcam.companion.data.model.GatewayEndpoint): Result<PairingPayload> = wrap {
        val root = getJson(endpoint, "/api/pairing")
        FleetJson.decodeFromJsonElement(PairingPayload.serializer(), root.getValue("payload"))
    }

    suspend fun devices(endpoint: com.fleetcam.companion.data.model.GatewayEndpoint): Result<List<DeviceSession>> = wrap {
        val root = getJson(endpoint, "/api/devices")
        FleetJson.decodeFromJsonElement(
            kotlinx.serialization.builtins.ListSerializer(DeviceSession.serializer()),
            root.getValue("devices"),
        )
    }

    suspend fun resources(
        endpoint: com.fleetcam.companion.data.model.GatewayEndpoint,
        channel: Int,
        date: String,
        alarmOnly: Boolean = false,
    ): Result<List<MediaResourceItem>> = wrap {
        val root = getJson(endpoint, "/api/resources?channel=$channel&date=$date&alarmOnly=${if (alarmOnly) 1 else 0}")
        FleetJson.decodeFromJsonElement(
            kotlinx.serialization.builtins.ListSerializer(MediaResourceItem.serializer()),
            root.getValue("items"),
        )
    }

    suspend fun diagnostics(endpoint: com.fleetcam.companion.data.model.GatewayEndpoint): Result<Diagnostics> = wrap {
        val root = getJson(endpoint, "/api/diagnostics")
        val diag = root["diagnostics"]?.jsonObject ?: JsonObject(emptyMap())
        Diagnostics(
            terminalId = diag["terminalId"]?.jsonPrimitive?.content,
            online = diag["online"]?.jsonPrimitive?.content?.toBoolean() ?: false,
            raw = diag,
        )
    }

    suspend fun recordings(endpoint: com.fleetcam.companion.data.model.GatewayEndpoint): Result<List<RecordingInfo>> = wrap {
        val root = getJson(endpoint, "/api/recordings")
        FleetJson.decodeFromJsonElement(
            kotlinx.serialization.builtins.ListSerializer(RecordingInfo.serializer()),
            root.getValue("recordings"),
        )
    }

    suspend fun startStream(endpoint: com.fleetcam.companion.data.model.GatewayEndpoint, quality: String): Result<Unit> = post(endpoint, "/api/stream/start", mapOf("quality" to quality))

    suspend fun stopStream(endpoint: com.fleetcam.companion.data.model.GatewayEndpoint, channel: Int): Result<Unit> =
        post(endpoint, "/api/stream/control", mapOf("action" to "stop", "channel" to channel))

    suspend fun setQuality(endpoint: com.fleetcam.companion.data.model.GatewayEndpoint, quality: String): Result<Unit> =
        post(endpoint, "/api/stream/quality", mapOf("quality" to quality))

    suspend fun intercom(endpoint: com.fleetcam.companion.data.model.GatewayEndpoint, start: Boolean): Result<Unit> =
        post(endpoint, "/api/intercom", mapOf("action" to if (start) "start" else "stop"))

    suspend fun playbackStart(
        endpoint: com.fleetcam.companion.data.model.GatewayEndpoint,
        channel: Int,
        startIso: String,
        endIso: String,
        speed: Int = 1,
    ): Result<Unit> = post(endpoint, "/api/playback/start", mapOf(
        "channel" to channel,
        "start" to startIso,
        "end" to endIso,
        "speed" to speed,
    ))

    suspend fun playbackControl(
        endpoint: com.fleetcam.companion.data.model.GatewayEndpoint,
        channel: Int,
        action: String,
        speed: Int? = null,
        timeIso: String? = null,
    ): Result<Unit> = post(endpoint, "/api/playback/control", buildMap {
        put("channel", channel)
        put("action", action)
        speed?.let { put("speed", it) }
        timeIso?.let { put("time", it) }
    })

    suspend fun writeParams(endpoint: com.fleetcam.companion.data.model.GatewayEndpoint, params: Map<String, Any?>): Result<Unit> =
        post(endpoint, "/api/params", params)

    suspend fun reboot(endpoint: com.fleetcam.companion.data.model.GatewayEndpoint): Result<Unit> =
        post(endpoint, "/api/device/reboot", emptyMap())

    suspend fun formatSd(endpoint: com.fleetcam.companion.data.model.GatewayEndpoint): Result<Unit> =
        post(endpoint, "/api/device/format-sd", emptyMap())

    suspend fun sendText(endpoint: com.fleetcam.companion.data.model.GatewayEndpoint, text: String): Result<Unit> =
        post(endpoint, "/api/device/text", mapOf("text" to text))

    suspend fun startRecording(endpoint: com.fleetcam.companion.data.model.GatewayEndpoint, channel: Int): Result<RecordingInfo> = wrap {
        val body = "{\"channel\":$channel}".toRequestBody(jsonMedia)
        val root = execute(endpoint, "/api/recordings/start", body).jsonObject
        FleetJson.decodeFromJsonElement(RecordingInfo.serializer(), root.getValue("recording"))
    }

    suspend fun captureSnapshot(endpoint: com.fleetcam.companion.data.model.GatewayEndpoint, channel: Int): Result<String> = wrap {
        val body = "{\"channel\":$channel}".toRequestBody(jsonMedia)
        execute(endpoint, "/api/snapshot", body).jsonObject.getValue("url").jsonPrimitive.content
    }

    suspend fun mediaHealth(endpoint: com.fleetcam.companion.data.model.GatewayEndpoint): Result<JsonObject> = wrap {
        val root = getJson(endpoint, "/api/media/health")
        root["mediamtx"]?.jsonObject ?: JsonObject(emptyMap())
    }

    suspend fun tunnelStart(endpoint: com.fleetcam.companion.data.model.GatewayEndpoint): Result<Unit> =
        post(endpoint, "/api/tunnel/start", emptyMap())

    suspend fun tunnelStop(endpoint: com.fleetcam.companion.data.model.GatewayEndpoint): Result<Unit> =
        post(endpoint, "/api/tunnel/stop", emptyMap())

    // ---- plumbing ----

    private suspend fun getJson(
        endpoint: com.fleetcam.companion.data.model.GatewayEndpoint,
        path: String,
    ): JsonObject = withContext(Dispatchers.IO) {
        val request = Request.Builder()
            .url(endpoint.baseUrl + path)
            .apply { endpoint.apiKey?.let { addHeader("X-Api-Key", it) } }
            .get()
            .build()
        val body = client.newCall(request).execute().use { response ->
            val text = response.body?.string().orEmpty()
            if (!response.isSuccessful) throw IllegalStateException("HTTP ${response.code}: ${text.take(200)}")
            text
        }
        FleetJson.parseToJsonElement(body).jsonObject
    }

    private suspend fun execute(
        endpoint: com.fleetcam.companion.data.model.GatewayEndpoint,
        path: String,
        body: okhttp3.RequestBody,
    ) = withContext(Dispatchers.IO) {
        val request = Request.Builder()
            .url(endpoint.baseUrl + path)
            .apply { endpoint.apiKey?.let { addHeader("X-Api-Key", it) } }
            .post(body)
            .build()
        val text = client.newCall(request).execute().use { response ->
            val payload = response.body?.string().orEmpty()
            if (!response.isSuccessful) throw IllegalStateException("HTTP ${response.code}: ${payload.take(200)}")
            payload
        }
        FleetJson.parseToJsonElement(text)
    }

    private suspend fun post(
        endpoint: com.fleetcam.companion.data.model.GatewayEndpoint,
        path: String,
        payload: Map<String, Any?>,
    ): Result<Unit> = wrap {
        val json = JsonObject(payload.mapValues { (_, v) ->
            when (v) {
                is Number -> kotlinx.serialization.json.JsonPrimitive(v)
                is Boolean -> kotlinx.serialization.json.JsonPrimitive(v)
                null -> kotlinx.serialization.json.JsonNull
                else -> kotlinx.serialization.json.JsonPrimitive(v.toString())
            }
        })
        execute(endpoint, path, json.toString().toRequestBody(jsonMedia))
        Unit
    }

    private inline fun <T> wrap(block: () -> T): Result<T> = runCatching(block).onFailure {
        Log.w(TAG, "request failed: ${it.message}")
    }

    companion object {
        private const val TAG = "CompanionApi"

        fun defaultClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(6, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .writeTimeout(20, TimeUnit.SECONDS)
            .build()
    }
}
