package com.fleetcam.companion.data.repo

import android.content.Context
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import com.fleetcam.companion.data.model.FleetJson
import com.fleetcam.companion.data.model.GatewayEndpoint
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map

private val Context.dataStore by preferencesDataStore(name = "fleetcam_settings")

/** Remembers the last paired gateway so the app reconnects on cold start. */
class SettingsStore(private val context: Context) {

    private val endpointKey = stringPreferencesKey("last_endpoint")
    private val qualityKey = stringPreferencesKey("stream_quality")
    private val smsHostKey = stringPreferencesKey("sms_host")
    private val smsApnKey = stringPreferencesKey("sms_apn")
    private val smsLowVKey = stringPreferencesKey("sms_low_v")

    suspend fun saveEndpoint(endpoint: GatewayEndpoint) {
        context.dataStore.edit { prefs ->
            prefs[endpointKey] = FleetJson.encodeToString(GatewayEndpoint.serializer(), endpoint)
        }
    }

    suspend fun loadEndpoint(): GatewayEndpoint? =
        context.dataStore.data.map { it[endpointKey] }.first()?.let {
            runCatching { FleetJson.decodeFromString(GatewayEndpoint.serializer(), it) }.getOrNull()
        }

    suspend fun saveQuality(quality: String) {
        context.dataStore.edit { it[qualityKey] = quality }
    }

    suspend fun loadQuality(): String = context.dataStore.data.map { it[qualityKey] ?: "main" }.first()

    suspend fun saveSmsPreferences(host: String, apn: String, lowV: String) {
        context.dataStore.edit {
            it[smsHostKey] = host
            it[smsApnKey] = apn
            it[smsLowVKey] = lowV
        }
    }

    suspend fun loadSmsPreferences(): Triple<String, String, String> {
        val prefs = context.dataStore.data.first()
        return Triple(
            prefs[smsHostKey] ?: "",
            prefs[smsApnKey] ?: "internet",
            prefs[smsLowVKey] ?: "23.2",
        )
    }
}
