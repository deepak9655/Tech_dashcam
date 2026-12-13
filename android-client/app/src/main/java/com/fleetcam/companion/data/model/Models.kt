package com.fleetcam.companion.data.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/**
 * Mirror of the gateway's `GatewaySnapshot` (pc-companion/src/state.ts).
 * Unknown fields are ignored so the app keeps working across gateway versions.
 */
val FleetJson: Json = Json {
    ignoreUnknownKeys = true
    isLenient = true
    encodeDefaults = true
    explicitNulls = false
}

@Serializable
data class GatewayConfig(
    val httpPort: Int = 3000,
    val jt808Port: Int = 7808,
    val jt1078Port: Int = 7107,
    val rtspPort: Int = 8554,
    val webrtcPort: Int = 8889,
    val hlsPort: Int = 8888,
    val heartbeatTimeoutMs: Long = 180_000,
)

@Serializable
data class NetworkAddress(
    val iface: String = "",
    val address: String = "",
    val cidr: String? = null,
    val mac: String = "",
)

@Serializable
data class NetworkSnapshot(
    val addresses: List<NetworkAddress> = emptyList(),
    val hostname: String = "",
    val platform: String = "",
    val preferredIp: String? = null,
    val mdnsName: String? = null,
    val publicHost: String? = null,
)

@Serializable
data class StatusFlags(
    val accOn: Boolean = false,
    val positioned: Boolean = false,
    val southLatitude: Boolean = false,
    val westLongitude: Boolean = false,
    val running: Boolean = false,
    val raw: Long = 0,
)

@Serializable
data class AlarmFlags(
    val emergency: Boolean = false,
    val overspeed: Boolean = false,
    val fatigueDriving: Boolean = false,
    val gnssFault: Boolean = false,
    val gnssAntennaCut: Boolean = false,
    val mainPowerDisconnect: Boolean = false,
    val mainPowerLowVoltage: Boolean = false,
    val cameraFault: Boolean = false,
    val videoLoss: Boolean = false,
    val mediaStorageFault: Boolean = false,
    val mediaStorageFull: Boolean = false,
    val illegalCard: Boolean = false,
    val cameraOcclusion: Boolean = false,
    val otherDeviceFault: Boolean = false,
    val raw: Long = 0,
) {
    /** Human-readable list for the telemetry card. */
    fun active(): List<String> = buildList {
        if (emergency) add("SOS")
        if (overspeed) add("Overspeed")
        if (fatigueDriving) add("Fatigue")
        if (gnssFault) add("GNSS fault")
        if (gnssAntennaCut) add("GNSS antenna")
        if (mainPowerDisconnect) add("Power cut")
        if (mainPowerLowVoltage) add("Low voltage")
        if (cameraFault) add("Camera fault")
        if (videoLoss) add("Video loss")
        if (mediaStorageFault) add("SD fault")
        if (mediaStorageFull) add("SD full")
        if (illegalCard) add("Illegal card")
        if (cameraOcclusion) add("Occluded")
    }
}

@Serializable
data class LocationReport(
    val alarm: Long = 0,
    val status: Long = 0,
    val latitude: Double = 0.0,
    val longitude: Double = 0.0,
    val altitude: Int = 0,
    val speedKmh: Double = 0.0,
    val heading: Int = 0,
    /** ISO-8601 timestamp emitted by the gateway (already UTC-normalised). */
    val time: String = "",
    val mileageKm: Double? = null,
    val alarmFlags: AlarmFlags = AlarmFlags(),
    val statusFlags: StatusFlags = StatusFlags(),
)

@Serializable
data class ParamSnapshot(
    val heartbeatInterval: Long? = null,
    val apn: String? = null,
    val apnUser: String? = null,
    val mainServerHost: String? = null,
    val mainServerTcpPort: Long? = null,
    val lowVoltageThreshold: Double? = null,
    val videoChannelCount: Int? = null,
)

@Serializable
data class AlarmEvent(
    val id: Long = 0,
    val ts: Long = 0,
    val terminalId: String = "",
    val code: String = "",
    val label: String = "",
    val severity: String = "info",
    val value: Long? = null,
)

@Serializable
data class DeviceSession(
    val terminalId: String = "",
    val imei: String? = null,
    val model: String? = null,
    val manufacturer: String? = null,
    val plate: String? = null,
    val state: String = "OFFLINE",
    val lastSeen: Long = 0,
    val remoteAddress: String = "",
    val location: LocationReport? = null,
    val params: ParamSnapshot? = null,
    val sdTotalBytes: Long? = null,
    val sdFreeBytes: Long? = null,
    val firmwareVersion: String? = null,
    val signalLevel: Int? = null,
    val alarms: List<AlarmEvent> = emptyList(),
    val intercomActive: Boolean = false,
) {
    val isOnline: Boolean get() = state == "ONLINE"
}

@Serializable
data class MediaStatus(
    val channel: Int = 1,
    val label: String = "",
    val codec: String = "unknown",
    val streamType: Int = 0,
    val fps: Double = 0.0,
    val kbps: Int = 0,
    val lastFrameAt: Long = 0,
    val publishing: Boolean = false,
    val error: String? = null,
)

@Serializable
data class PacketTrace(
    val id: Long = 0,
    val ts: Long = 0,
    val direction: String = "in",
    val terminalId: String = "",
    val msgId: Int = 0,
    val msgName: String = "",
    val bytes: Int = 0,
    val summary: String = "",
    val hex: String = "",
)

@Serializable
data class MediaResourceItem(
    val channel: Int = 1,
    val startTime: String = "",
    val endTime: String = "",
    val alarmFlag: Long = 0,
    val mediaType: Int = 0,
    val fileSizeBytes: Long = 0,
) {
    val hasAlarm: Boolean get() = alarmFlag != 0L
}

@Serializable
data class ResourceSnapshot(
    val terminalId: String = "",
    val channel: Int = 1,
    val fetchedAt: Long = 0,
    val items: List<MediaResourceItem> = emptyList(),
)

@Serializable
data class RecordingInfo(
    val id: String = "",
    val channel: Int = 1,
    val label: String = "",
    val startedAt: Long = 0,
    val endedAt: Long? = null,
    val bytes: Long = 0,
    val path: String = "",
    val url: String = "",
)

@Serializable
data class GatewayStats(
    val jt808Connections: Int = 0,
    val jt1078Connections: Int = 0,
    val bytesIn: Long = 0,
    val framesIn: Long = 0,
    val wsClients: Int = 0,
)

@Serializable
data class TunnelStatus(
    val mode: String = "none",
    val status: String = "disabled",
    val url: String? = null,
    val tcpEndpoint: String? = null,
    val detail: String? = null,
)

@Serializable
data class PairingPayload(
    // Verbose form (from GET /api/pairing)
    val v: Int = 1,
    @SerialName("name") val name: String? = null,
    @SerialName("host") val host: String? = null,
    val remoteHost: String? = null,
    val apiPort: Int = 3000,
    val jt808Port: Int = 7808,
    val jt1078Port: Int = 7107,
    val rtspPort: Int = 8554,
    val webrtcPort: Int = 8889,
    val hlsPort: Int = 8888,
    val ws: String? = null,
    val http: String? = null,
    val apiKey: String? = null,
    // Compact QR form keys: n h x p s m w r l k
    val n: String? = null,
    val h: String? = null,
    val x: String? = null,
    val p: Int? = null,
    val s: Int? = null,
    val m: Int? = null,
    val w: Int? = null,
    val r: Int? = null,
    val l: Int? = null,
    val k: String? = null,
) {
    /** Normalises both wire forms into one usable value object. */
    fun toEndpoint(): GatewayEndpoint {
        val resolvedHost = host ?: h ?: remoteHost ?: x ?: "127.0.0.1"
        val resolvedApi = p ?: apiPort
        return GatewayEndpoint(
            name = name ?: n ?: "FleetCam Companion",
            host = resolvedHost,
            apiPort = resolvedApi,
            jt808Port = s ?: jt808Port,
            jt1078Port = m ?: jt1078Port,
            webrtcPort = w ?: webrtcPort,
            rtspPort = r ?: rtspPort,
            hlsPort = l ?: hlsPort,
            apiKey = apiKey ?: k,
            source = "QR",
        )
    }
}

@Serializable
data class GatewaySnapshot(
    val serverTime: Long = 0,
    val uptimeSec: Long = 0,
    val config: GatewayConfig = GatewayConfig(),
    val devices: List<DeviceSession> = emptyList(),
    val network: NetworkSnapshot = NetworkSnapshot(),
    val media: List<MediaStatus> = emptyList(),
    val recordings: List<RecordingInfo> = emptyList(),
    val packets: List<PacketTrace> = emptyList(),
    val resources: List<ResourceSnapshot> = emptyList(),
    val tunnel: TunnelStatus = TunnelStatus(),
    val stats: GatewayStats = GatewayStats(),
) {
    val onlineDevice: DeviceSession?
        get() = devices.filter { it.isOnline }.maxByOrNull { it.lastSeen } ?: devices.maxByOrNull { it.lastSeen }
}

/** Everything the app needs to talk to one PC Companion. */
@Serializable
data class GatewayEndpoint(
    val name: String = "FleetCam Companion",
    val host: String = "",
    val apiPort: Int = 3000,
    val jt808Port: Int = 7808,
    val jt1078Port: Int = 7107,
    val webrtcPort: Int = 8889,
    val rtspPort: Int = 8554,
    val hlsPort: Int = 8888,
    val apiKey: String? = null,
    val source: String = "MANUAL",
) {
    val baseUrl: String get() = "http://$host:$apiPort"
    val wsUrl: String get() = "ws://$host:$apiPort/ws"
    val whepFront: String get() = "http://$host:$webrtcPort/cam1/whep"
    val whepCabin: String get() = "http://$host:$webrtcPort/cam2/whep"
    val rtspFront: String get() = "rtsp://$host:$rtspPort/cam1"
    val rtspCabin: String get() = "rtsp://$host:$rtspPort/cam2"
    val hlsFront: String get() = "http://$host:$hlsPort/cam1/index.m3u8"
    val hlsCabin: String get() = "http://$host:$hlsPort/cam2/index.m3u8"
    fun rtsp(channel: Int): String = "rtsp://$host:$rtspPort/cam$channel"
    fun hls(channel: Int): String = "http://$host:$hlsPort/cam$channel/index.m3u8"
    fun whep(channel: Int): String = "http://$host:$webrtcPort/cam$channel/whep"
    val displayName: String get() = "$name · $host"
}
