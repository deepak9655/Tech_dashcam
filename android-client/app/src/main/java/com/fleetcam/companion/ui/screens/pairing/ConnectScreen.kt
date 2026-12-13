package com.fleetcam.companion.ui.screens.pairing

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Bolt
import androidx.compose.material.icons.filled.Dns
import androidx.compose.material.icons.filled.QrCodeScanner
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Sms
import androidx.compose.material.icons.filled.Wifi
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.fleetcam.companion.data.model.GatewayEndpoint
import com.fleetcam.companion.ui.theme.FleetStatus
import com.fleetcam.companion.ui.theme.MonoStyle
import org.koin.androidx.compose.koinViewModel

/**
 * "Connect" screen — the first thing a technician sees.
 * mDNS list first (one tap), QR second, manual IP as the fallback.
 */
@Composable
fun ConnectScreen(
    onConnected: () -> Unit,
    viewModel: PairingViewModel = koinViewModel(),
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    var manualExpanded by remember { mutableStateOf(false) }

    LaunchedEffect(state.connected) { if (state.connected != null) onConnected() }

    Column(Modifier.fillMaxSize().padding(horizontal = 20.dp)) {
        Spacer(Modifier.height(28.dp))
        BrandHeader()
        Spacer(Modifier.height(24.dp))

        // --- discovery ---
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Filled.Wifi, null, tint = FleetStatus.ok, modifier = Modifier.size(18.dp))
                Spacer(Modifier.width(8.dp))
                Text("Nearby PC Companions", style = MaterialTheme.typography.titleMedium)
            }
            IconButton(onClick = viewModel::startDiscovery) {
                Icon(Icons.Filled.Refresh, "Rescan", modifier = Modifier.size(20.dp))
            }
        }
        Text(
            "Same Wi-Fi or phone hotspot · ${'_fleetcam._tcp'}",
            style = MaterialTheme.typography.bodySmall,
            color = FleetStatus.muted,
            fontFamily = FontFamily.Monospace,
        )
        Spacer(Modifier.height(12.dp))

        when {
            state.searching && state.discovered.isEmpty() -> SearchingCard()
            state.discovered.isEmpty() -> EmptyDiscoveryCard(onScan = viewModel::openScanner)
            else -> LazyColumn(
                Modifier.fillMaxWidth().height(if (state.discovered.size > 2) 220.dp else 160.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                items(state.discovered, key = { it.host }) { endpoint ->
                    DiscoveryRow(
                        endpoint = endpoint,
                        connecting = state.connecting?.host == endpoint.host,
                        onClick = { viewModel.connect(endpoint) },
                    )
                }
            }
        }

        Spacer(Modifier.height(18.dp))
        Box(
            Modifier.fillMaxWidth().height(1.dp)
                .background(MaterialTheme.colorScheme.outline.copy(alpha = 0.6f)),
        )
        Spacer(Modifier.height(18.dp))

        // --- QR + SMS ---
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Button(
                onClick = viewModel::openScanner,
                modifier = Modifier.weight(1f).height(52.dp),
                shape = RoundedCornerShape(12.dp),
            ) {
                Icon(Icons.Filled.QrCodeScanner, null, modifier = Modifier.size(19.dp))
                Spacer(Modifier.width(8.dp))
                Text("Scan PC QR")
            }
            OutlinedButton(
                onClick = viewModel::openSmsSheet,
                modifier = Modifier.weight(1f).height(52.dp),
                shape = RoundedCornerShape(12.dp),
            ) {
                Icon(Icons.Filled.Sms, null, modifier = Modifier.size(18.dp))
                Spacer(Modifier.width(8.dp))
                Text("SMS setup")
            }
        }

        Spacer(Modifier.height(12.dp))
        TextButton(onClick = { manualExpanded = !manualExpanded }, modifier = Modifier.fillMaxWidth()) {
            Icon(Icons.Filled.Dns, null, modifier = Modifier.size(16.dp))
            Spacer(Modifier.width(6.dp))
            Text(if (manualExpanded) "Hide manual entry" else "Enter IP address manually")
        }

        AnimatedVisibility(manualExpanded) {
            Card(
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant),
                shape = RoundedCornerShape(14.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(Modifier.padding(14.dp)) {
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        OutlinedTextField(
                            value = state.manualHost,
                            onValueChange = viewModel::setManualHost,
                            label = { Text("PC IP / Tailscale") },
                            placeholder = { Text("192.168.43.1") },
                            singleLine = true,
                            textStyle = MonoStyle,
                            modifier = Modifier.weight(2f),
                        )
                        OutlinedTextField(
                            value = state.manualPort,
                            onValueChange = viewModel::setManualPort,
                            label = { Text("Port") },
                            singleLine = true,
                            textStyle = MonoStyle,
                            modifier = Modifier.weight(1f),
                        )
                    }
                    Spacer(Modifier.height(10.dp))
                    Button(onClick = viewModel::connectManual, modifier = Modifier.fillMaxWidth()) {
                        Text("Connect")
                    }
                }
            }
        }

        Spacer(Modifier.weight(1f))
        AnimatedVisibility(state.error != null) {
            ErrorBanner(message = state.error ?: "", onDismiss = viewModel::clearError)
        }
        Spacer(Modifier.height(16.dp))
        Text(
            "FleetCam Companion pairs directly with your PC — no cloud account, no internet required.",
            style = MaterialTheme.typography.bodySmall,
            color = FleetStatus.muted,
            textAlign = TextAlign.Center,
            modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(20.dp))
    }

    if (state.showScanner) {
        QrScannerScreen(
            onScanned = viewModel::onQrScanned,
            onDismiss = viewModel::closeScanner,
        )
    }
    if (state.showSmsSheet) {
        SmsHelperSheet(
            endpoint = state.connected ?: GatewayEndpoint(host = state.manualHost.ifBlank { "192.168.1.20" }),
            host = state.smsHost,
            apn = state.smsApn,
            lowVolts = state.smsLowV,
            onHostChange = viewModel::setSmsHost,
            onApnChange = viewModel::setSmsApn,
            onLowVChange = viewModel::setSmsLowV,
            onDismiss = viewModel::closeSmsSheet,
            onSent = { viewModel.showInfo("SMS handed to the messaging app") },
        )
    }
}

@Composable
private fun BrandHeader() {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Box(
            Modifier.size(52.dp)
                .background(
                    Brush.linearGradient(listOf(Color(0xFF0891B2), Color(0xFF22D3EE))),
                    RoundedCornerShape(14.dp),
                ),
            contentAlignment = Alignment.Center,
        ) {
            Icon(Icons.Filled.Bolt, null, tint = Color(0xFF04222B), modifier = Modifier.size(28.dp))
        }
        Spacer(Modifier.width(14.dp))
        Column {
            Text(
                "FleetCam Studio",
                style = MaterialTheme.typography.headlineSmall,
                fontWeight = FontWeight.SemiBold,
            )
            Text(
                "Pair with your PC gateway",
                style = MaterialTheme.typography.bodyMedium,
                color = FleetStatus.muted,
            )
        }
    }
}

@Composable
private fun SearchingCard() {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = MaterialTheme.colorScheme.surfaceVariant,
        modifier = Modifier.fillMaxWidth().height(120.dp),
    ) {
        Row(Modifier.fillMaxSize(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center) {
            CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp)
            Spacer(Modifier.width(12.dp))
            Text("Scanning the network…", color = FleetStatus.muted)
        }
    }
}

@Composable
private fun EmptyDiscoveryCard(onScan: () -> Unit) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = MaterialTheme.colorScheme.surfaceVariant,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(16.dp)) {
            Text("No PC Companion found yet", style = MaterialTheme.typography.titleSmall)
            Spacer(Modifier.height(4.dp))
            Text(
                "Start the dashboard on your PC (http://localhost:3000) and make sure both devices are on the same network. Scan the QR code if mDNS is blocked.",
                style = MaterialTheme.typography.bodySmall,
                color = FleetStatus.muted,
            )
            Spacer(Modifier.height(10.dp))
            TextButton(onClick = onScan) { Text("Scan QR instead") }
        }
    }
}

@Composable
private fun DiscoveryRow(endpoint: GatewayEndpoint, connecting: Boolean, onClick: () -> Unit) {
    Card(
        shape = RoundedCornerShape(14.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant),
        modifier = Modifier.fillMaxWidth().clickable(enabled = !connecting, onClick = onClick),
    ) {
        Row(
            Modifier.padding(horizontal = 14.dp, vertical = 12.dp).fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(Modifier.size(9.dp).background(FleetStatus.ok, RoundedCornerShape(50)))
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text(endpoint.name, style = MaterialTheme.typography.titleSmall)
                Text(
                    "${endpoint.host}:${endpoint.apiPort} · 808:${endpoint.jt808Port}",
                    style = MonoStyle,
                    color = FleetStatus.muted,
                )
            }
            if (connecting) {
                CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
            } else {
                val label = if (endpoint.source == "MDNS") "Connect" else "Probe"
                Button(
                    onClick = onClick,
                    shape = RoundedCornerShape(9.dp),
                    contentPadding = ButtonDefaults.ContentPadding,
                ) { Text(label) }
            }
        }
    }
}

@Composable
private fun ErrorBanner(message: String, onDismiss: () -> Unit) {
    Surface(
        color = MaterialTheme.colorScheme.errorContainer,
        shape = RoundedCornerShape(12.dp),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(
                message,
                color = MaterialTheme.colorScheme.onErrorContainer,
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.weight(1f),
            )
            TextButton(onClick = onDismiss) { Text("Dismiss") }
        }
    }
}

