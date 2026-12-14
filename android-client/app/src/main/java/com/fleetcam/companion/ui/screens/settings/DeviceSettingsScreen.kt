package com.fleetcam.companion.ui.screens.settings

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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Memory
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.SdCard
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Snackbar
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.fleetcam.companion.ui.theme.FleetStatus
import com.fleetcam.companion.ui.theme.MonoStyle
import org.koin.androidx.compose.koinViewModel

@Composable
fun DeviceSettingsScreen(viewModel: DeviceSettingsViewModel = koinViewModel()) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    var confirmReboot by remember { mutableStateOf(false) }
    var confirmFormat by remember { mutableStateOf(false) }

    Box(Modifier.fillMaxSize()) {
        Column(
            Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 14.dp),
        ) {
            Spacer(Modifier.height(10.dp))
            HealthCard(state)
            Spacer(Modifier.height(12.dp))
            ParamCard(state, viewModel)
            Spacer(Modifier.height(12.dp))
            MaintenanceCard(
                state = state,
                onReboot = { confirmReboot = true },
                onFormat = { confirmFormat = true },
                onDiagnostics = viewModel::runDiagnostics,
                onText = viewModel::sendText,
            )
            if (state.diag != null) {
                Spacer(Modifier.height(12.dp))
                Card(
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant),
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(Modifier.padding(12.dp)) {
                        Text("DIAGNOSTICS", style = MaterialTheme.typography.labelSmall, color = FleetStatus.muted)
                        Spacer(Modifier.height(6.dp))
                        Text(
                            state.diag.toString().replace(",", ",\n"),
                            style = MonoStyle,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
            Spacer(Modifier.height(24.dp))
        }

        if (state.message != null) {
            Snackbar(
                modifier = Modifier.align(Alignment.BottomCenter).padding(14.dp),
                action = { TextButton(onClick = viewModel::consumeMessage) { Text("OK") } },
            ) { Text(state.message ?: "") }
        }
    }

    if (confirmReboot) {
        ConfirmDialog(
            title = "Reboot dashcam?",
            body = "Sends 0x8105. Recording stops for ~40 seconds while the T98 restarts.",
            confirmLabel = "Reboot",
            onConfirm = { confirmReboot = false; viewModel.reboot() },
            onDismiss = { confirmReboot = false },
        )
    }
    if (confirmFormat) {
        ConfirmDialog(
            title = "Format SD card?",
            body = "Every clip on the microSD card will be erased. This cannot be undone.",
            confirmLabel = "Format",
            destructive = true,
            onConfirm = { confirmFormat = false; viewModel.formatSd() },
            onDismiss = { confirmFormat = false },
        )
    }
}

@Composable
private fun HealthCard(state: DeviceSettingsUiState) {
    val dev = state.device
    Card(
        shape = RoundedCornerShape(14.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Filled.Memory, null, modifier = Modifier.size(18.dp))
                Spacer(Modifier.width(8.dp))
                Text(if (dev != null) "Device health" else "No device online", style = MaterialTheme.typography.titleSmall)
                Spacer(Modifier.weight(1f))
                AssistChip(
                    onClick = {},
                    label = { Text(dev?.state ?: "OFFLINE", style = MaterialTheme.typography.labelSmall) },
                )
            }
            Spacer(Modifier.height(10.dp))
            InfoRow("Terminal ID", dev?.terminalId ?: "—")
            InfoRow("IMEI", dev?.imei ?: "—")
            InfoRow("Model", dev?.model ?: "BSJ T98")
            InfoRow("Firmware", dev?.firmwareVersion ?: "—")
            InfoRow("Plate", dev?.plate ?: "—")
            InfoRow("Remote", dev?.remoteAddress ?: "—")
            InfoRow(
                "SD card",
                if (dev?.sdTotalBytes != null && dev.sdTotalBytes!! > 0) {
                    "%.1f GB free of %.1f GB".format((dev.sdFreeBytes ?: 0) / 1e9, dev.sdTotalBytes!! / 1e9)
                } else "—",
            )
            InfoRow("APN", dev?.params?.apn ?: "—")
            InfoRow("Server", listOfNotNull(dev?.params?.mainServerHost, dev?.params?.mainServerTcpPort?.toString()).joinToString(":").ifBlank { "—" })
        }
    }
}

@Composable
private fun ParamCard(state: DeviceSettingsUiState, viewModel: DeviceSettingsViewModel) {
    Card(
        shape = RoundedCornerShape(14.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp)) {
            Text("Terminal parameters (0x8103)", style = MaterialTheme.typography.titleSmall)
            Spacer(Modifier.height(4.dp))
            Text(
                "Written over TCP — works even with no SMS credit on the dashcam SIM.",
                style = MaterialTheme.typography.bodySmall,
                color = FleetStatus.muted,
            )
            Spacer(Modifier.height(10.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(
                    value = state.apn,
                    onValueChange = viewModel::setApn,
                    label = { Text("APN") },
                    singleLine = true,
                    textStyle = MonoStyle,
                    modifier = Modifier.weight(1f),
                )
                OutlinedTextField(
                    value = state.heartbeatSeconds,
                    onValueChange = viewModel::setHeartbeat,
                    label = { Text("Heartbeat (s)") },
                    singleLine = true,
                    textStyle = MonoStyle,
                    modifier = Modifier.weight(1f),
                )
            }
            Spacer(Modifier.height(8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(
                    value = state.serverHost,
                    onValueChange = viewModel::setServerHost,
                    label = { Text("Server host") },
                    singleLine = true,
                    textStyle = MonoStyle,
                    modifier = Modifier.weight(2f),
                )
                OutlinedTextField(
                    value = state.serverPort,
                    onValueChange = viewModel::setServerPort,
                    label = { Text("Port") },
                    singleLine = true,
                    textStyle = MonoStyle,
                    modifier = Modifier.weight(1f),
                )
            }
            Spacer(Modifier.height(10.dp))
            Text("Battery bus", style = MaterialTheme.typography.labelSmall, color = FleetStatus.muted)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                listOf("12V", "24V").forEach { bus ->
                    FilterChip(
                        selected = state.busVoltage == bus,
                        onClick = { viewModel.setBusVoltage(bus); viewModel.applyBusPreset() },
                        label = { Text(bus, style = MaterialTheme.typography.labelSmall) },
                    )
                }
                Spacer(Modifier.width(4.dp))
                OutlinedTextField(
                    value = state.lowVoltage,
                    onValueChange = viewModel::setLowVoltage,
                    label = { Text("Cutoff (V)") },
                    singleLine = true,
                    textStyle = MonoStyle,
                    modifier = Modifier.weight(1f),
                )
            }
            Spacer(Modifier.height(10.dp))
            Button(
                onClick = viewModel::saveParams,
                enabled = !state.busy,
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(10.dp),
            ) {
                if (state.busy) CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                else Text("Apply over TCP")
            }
        }
    }
}

@Composable
private fun MaintenanceCard(
    state: DeviceSettingsUiState,
    onReboot: () -> Unit,
    onFormat: () -> Unit,
    onDiagnostics: () -> Unit,
    onText: (String) -> Unit,
) {
    var text by remember { mutableStateOf("") }
    Card(
        shape = RoundedCornerShape(14.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Filled.Warning, null, tint = MaterialTheme.colorScheme.error, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text("Maintenance", style = MaterialTheme.typography.titleSmall)
            }
            Spacer(Modifier.height(10.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(onClick = onDiagnostics, modifier = Modifier.weight(1f)) {
                    Icon(Icons.Filled.Refresh, null, modifier = Modifier.size(15.dp))
                    Spacer(Modifier.width(6.dp))
                    Text("Diagnose")
                }
                OutlinedButton(onClick = onReboot, modifier = Modifier.weight(1f)) { Text("Reboot") }
            }
            Spacer(Modifier.height(8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(
                    onClick = onFormat,
                    modifier = Modifier.weight(1f),
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error),
                ) {
                    Icon(Icons.Filled.SdCard, null, modifier = Modifier.size(15.dp))
                    Spacer(Modifier.width(6.dp))
                    Text("Format SD")
                }
                OutlinedButton(
                    onClick = { if (text.isNotBlank()) onText(text) },
                    modifier = Modifier.weight(1f),
                ) { Text("Send text") }
            }
            Spacer(Modifier.height(8.dp))
            OutlinedTextField(
                value = text,
                onValueChange = { text = it },
                label = { Text("Text dispatch (0x8300)") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            if (state.busy) {
                Spacer(Modifier.height(8.dp))
                CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
            }
        }
    }
}

@Composable
private fun InfoRow(label: String, value: String) {
    Row(Modifier.fillMaxWidth().padding(vertical = 2.dp)) {
        Text(label, style = MaterialTheme.typography.bodySmall, color = FleetStatus.muted, modifier = Modifier.weight(1f))
        Text(value, style = MonoStyle, fontWeight = FontWeight.Medium)
    }
    HorizontalDivider(color = MaterialTheme.colorScheme.outline.copy(alpha = 0.25f))
}

@Composable
private fun ConfirmDialog(
    title: String,
    body: String,
    confirmLabel: String,
    destructive: Boolean = false,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    androidx.compose.material3.AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = { Text(body) },
        confirmButton = {
            Button(
                onClick = onConfirm,
                colors = if (destructive) ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error) else ButtonDefaults.buttonColors(),
            ) { Text(confirmLabel) }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}
