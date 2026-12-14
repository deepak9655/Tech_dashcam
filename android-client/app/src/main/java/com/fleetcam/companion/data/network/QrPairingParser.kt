package com.fleetcam.companion.data.network

import com.fleetcam.companion.data.model.FleetJson
import com.fleetcam.companion.data.model.GatewayEndpoint
import com.fleetcam.companion.data.model.PairingPayload

/**
 * Parses the pairing QR produced by the PC dashboard.
 *
 * The gateway emits a *compact* payload inside the QR (`h`, `p`, `s`, `m`, `w`,
 * `r`, `l`) so the code stays small enough to scan instantly, but this parser
 * also accepts the verbose `/api/pairing` JSON, a bare `host:port` string and
 * `fleetcam://` deep links — old dashboards and manual entry all work.
 */
object QrPairingParser {

    sealed interface Result {
        data class Ok(val endpoint: GatewayEndpoint) : Result
        data class Error(val message: String) : Result
    }

    fun parse(raw: String): Result {
        val text = raw.trim()
        if (text.isEmpty()) return Result.Error("Empty QR code")

        // 1) fleetcam:// deep link
        if (text.startsWith("fleetcam://", ignoreCase = true)) {
            return parseDeepLink(text)
        }

        // 2) JSON (compact or verbose)
        if (text.startsWith("{")) {
            return runCatching {
                val payload = FleetJson.decodeFromString(PairingPayload.serializer(), text)
                val endpoint = payload.toEndpoint()
                if (endpoint.host.isBlank()) Result.Error("QR has no host")
                else Result.Ok(endpoint)
            }.getOrElse { Result.Error("Invalid pairing JSON: ${it.message}") }
        }

        // 3) host:port or bare host
        return runCatching {
            val cleaned = SmsCommandsHost.clean(text)
            val parts = cleaned.split(":")
            val host = parts[0]
            val port = parts.getOrNull(1)?.toIntOrNull() ?: 3000
            if (host.isBlank()) Result.Error("No host in QR")
            else Result.Ok(GatewayEndpoint(host = host, apiPort = port, source = "QR"))
        }.getOrElse { Result.Error("Unreadable QR: ${it.message}") }
    }

    private fun parseDeepLink(text: String): Result {
        val url = runCatching { java.net.URI(text) }.getOrNull()
            ?: return Result.Error("Malformed deep link")
        val host = url.host ?: url.authority?.substringBefore(':')
        if (host.isNullOrBlank()) return Result.Error("Deep link has no host")
        val query = (url.query ?: "").split("&").mapNotNull {
            val idx = it.indexOf('=')
            if (idx <= 0) null else it.substring(0, idx) to it.substring(idx + 1)
        }.toMap()
        return Result.Ok(
            GatewayEndpoint(
                name = query["name"] ?: "FleetCam Companion",
                host = host,
                apiPort = query["port"]?.toIntOrNull() ?: (url.port.takeIf { it > 0 } ?: 3000),
                jt808Port = query["jt808"]?.toIntOrNull() ?: 7808,
                jt1078Port = query["jt1078"]?.toIntOrNull() ?: 7107,
                webrtcPort = query["webrtc"]?.toIntOrNull() ?: 8889,
                apiKey = query["key"],
                source = "QR",
            ),
        )
    }

    /** Builds the deep link used by the "Copy pairing link" button. */
    fun toDeepLink(endpoint: GatewayEndpoint): String = buildString {
        append("fleetcam://pair?host=").append(endpoint.host)
        append("&port=").append(endpoint.apiPort)
        append("&jt808=").append(endpoint.jt808Port)
        append("&jt1078=").append(endpoint.jt1078Port)
        append("&webrtc=").append(endpoint.webrtcPort)
        endpoint.apiKey?.let { append("&key=").append(it) }
    }

    /** Small alias so the comment above stays readable. */
    private object SmsCommandsHost {
        fun clean(input: String): String = input
            .removePrefix("http://").removePrefix("https://").removePrefix("rtsp://")
            .substringBefore('/')
    }
}
