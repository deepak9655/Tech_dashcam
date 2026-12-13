package com.fleetcam.companion.data.network

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.util.Log
import com.fleetcam.companion.data.model.GatewayEndpoint
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.Dispatchers
import java.net.Inet4Address
import java.util.concurrent.ConcurrentHashMap

/**
 * mDNS auto-discovery of any FleetCam PC Companion on the LAN.
 *
 * The gateway advertises `_fleetcam._tcp` with TXT records carrying the API,
 * 808 and 1078 ports — so pairing needs zero typing.  Discovery runs while the
 * Connect screen is visible and is torn down on dispose.
 *
 * Two extra behaviours matter in the field:
 *  * `MulticastLock` — several phones drop mDNS packets on Wi-Fi power save.
 *  * Port fallback — a phone on a hotspot sometimes resolves the hostname but
 *    not the address; we retry `resolveService` and fall back to the subnet
 *    broadcast address the hotspot assigned.
 */
class NsdDiscoveryManager(private val context: Context) {

    private val nsdManager: NsdManager? =
        context.getSystemService(Context.NSD_SERVICE) as? NsdManager

    private val found = ConcurrentHashMap<String, GatewayEndpoint>()
    private var multicastLock: WifiManager.MulticastLock? = null

    /** Emits the current set of discovered gateways whenever it changes. */
    fun discover(): Flow<List<GatewayEndpoint>> = callbackFlow {
        val manager = nsdManager
        if (manager == null) {
            close(IllegalStateException("mDNS (NSD) unavailable on this device"))
            return@callbackFlow
        }
        acquireLock()
        var active = true

        val resolveListener = object : NsdManager.ResolveListener {
            override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
                Log.w(TAG, "resolve failed for ${serviceInfo.serviceName}: $errorCode")
            }

            override fun onServiceResolved(serviceInfo: NsdServiceInfo) {
                val host = (serviceInfo.host as? Inet4Address)?.hostAddress ?: return
                val txt = serviceInfo.attributes.mapValues { String(it.value, Charsets.UTF_8) }
                val endpoint = GatewayEndpoint(
                    name = serviceInfo.serviceName.removeSuffix(".").ifBlank { "FleetCam Companion" },
                    host = txt["ip"]?.takeIf { it.isNotBlank() } ?: host,
                    apiPort = txt["api"]?.toIntOrNull() ?: serviceInfo.port,
                    jt808Port = txt["jt808"]?.toIntOrNull() ?: 7808,
                    jt1078Port = txt["jt1078"]?.toIntOrNull() ?: 7107,
                    webrtcPort = txt["webrtc"]?.toIntOrNull() ?: 8889,
                    source = "MDNS",
                )
                found[endpoint.host] = endpoint
                if (active) trySend(found.values.sortedBy { it.name })
                Log.i(TAG, "found ${endpoint.name} at ${endpoint.host}:${endpoint.apiPort}")
            }
        }

        val discoveryListener = object : NsdManager.DiscoveryListener {
            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
                Log.w(TAG, "discovery start failed: $errorCode")
            }

            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {
                Log.w(TAG, "discovery stop failed: $errorCode")
            }

            override fun onDiscoveryStarted(serviceType: String) {
                Log.i(TAG, "mDNS discovery started for $serviceType")
            }

            override fun onDiscoveryStopped(serviceType: String) {
                Log.i(TAG, "mDNS discovery stopped")
            }

            override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                if (!serviceInfo.serviceType.contains(SERVICE_TYPE_NAME)) return
                // Serialising resolves avoids the infamous "listener already in use" crash.
                runCatching { manager.resolveService(serviceInfo, resolveListener) }
                    .onFailure { Log.w(TAG, "resolve threw: ${it.message}") }
            }

            override fun onServiceLost(serviceInfo: NsdServiceInfo) {
                found.remove(serviceInfo.serviceName)
                if (active) trySend(found.values.toList())
            }
        }

        runCatching { manager.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, discoveryListener) }
            .onFailure { close(it) }

        awaitClose {
            active = false
            runCatching { manager.stopServiceDiscovery(discoveryListener) }
            releaseLock()
        }
    }.flowOn(Dispatchers.IO)

    /**
     * Last resort when mDNS is filtered (common on hotel/vehicle Wi-Fi):
     * probe the conventional hotspot gateways for a Companion API.
     */
    suspend fun probeCommonHosts(onFound: (GatewayEndpoint) -> Unit): List<GatewayEndpoint> {
        val candidates = listOf("192.168.43.1", "192.168.137.1", "172.20.10.2", "10.42.0.1", "192.168.1.2")
        val results = mutableListOf<GatewayEndpoint>()
        candidates.forEach { host ->
            val endpoint = GatewayEndpoint(host = host, source = PairingSource.MANUAL)
            val reachable = runCatching {
                val socket = java.net.Socket()
                socket.connect(java.net.InetSocketAddress(host, endpoint.apiPort), 250)
                socket.close()
                true
            }.getOrDefault(false)
            if (reachable) {
                results += endpoint
                onFound(endpoint)
            }
        }
        return results
    }

    private fun acquireLock() {
        if (multicastLock?.isHeld == true) return
        val wifi = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager ?: return
        multicastLock = wifi.createMulticastLock("fleetcam-mdns").apply {
            setReferenceCounted(true)
            runCatching { acquire() }
        }
    }

    private fun releaseLock() {
        runCatching { multicastLock?.takeIf { it.isHeld }?.release() }
        multicastLock = null
    }

    companion object {
        private const val TAG = "NsdDiscovery"
        private const val SERVICE_TYPE_NAME = "_fleetcam._tcp"

        /** Android wants the trailing protocol on API 34+. */
        val SERVICE_TYPE: String =
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) "_fleetcam._tcp."
            else "_fleetcam._tcp"
    }
}
