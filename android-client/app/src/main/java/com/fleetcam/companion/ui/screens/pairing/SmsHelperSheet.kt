package com.fleetcam.companion.ui.screens.pairing

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.Send
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.unit.dp
import com.fleetcam.companion.data.model.GatewayEndpoint
import com.fleetcam.companion.data.protocol.SmsCommands
import com.fleetcam.companion.ui.theme.FleetStatus
import com.fleetcam.companion.ui.theme.MonoStyle

/**
 * SMS configurator helper.
 *
 * The T98 is configured by SMS before it can ever reach the PC (`*TCP1#ip,port*`
 * etc.).  Android does not let apps send SMS silently on modern versions, so we
 * build the exact string and hand it to the user's messaging app with
 * `ACTION_SENDTO` — one tap, no typing, no SMS permissions in the manifest.
 */
@Composable
fun SmsHelperSheet(
    endpoint: GatewayEndpoint,
    host: String,
    apn: String,
    lowVolts: String,
    onHostChange: (String) -> Unit,
    onApnChange: (String) -> Unit,
    onLowVChange: (String) -> Unit,
    onDismiss: () -> Unit,
    onSent: () -> Unit,
) {
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var lastCommand by remember { mutableStateOf<String?>(null) }

    val resolvedHost = host.ifBlank { endpoint.host }
    val port = endpoint.jt808Port
    val volts = lowVolts.toDoubleOrNull() ?: 23.2

    val commands = listOf(
        "TCP server" to SmsCommands.tcpServer(resolvedHost, port),
        "APN" to SmsCommands.apn(apn.ifBlank { "internet" }),
        "Low-voltage cutoff" to SmsCommands.lowVoltage(volts),
        "Get GPRS info" to SmsCommands.getInfo(),
        "Reboot device" to SmsCommands.reboot(),
        "Start stream" to SmsCommands.stream(1, 1),
    )

    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = sheetState) {
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 20.dp).padding(bottom = 28.dp)
                .verticalScroll(rememberScrollState()),
        ) {
            Text("Device SMS setup", style = MaterialTheme.typography.titleLarge)
            Spacer(Modifier.height(4.dp))
            Text(
                "Send these from the phone that owns the dashcam SIM. Tap a chip to load it, then Send.",
                style = MaterialTheme.typography.bodySmall,
                color = FleetStatus.muted,
            )
            Spacer(Modifier.height(14.dp))

            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(
                    value = host,
                    onValueChange = onHostChange,
                    label = { Text("PC IP / tunnel host") },
                    singleLine = true,
                    textStyle = MonoStyle,
                    modifier = Modifier.weight(2f),
                )
                OutlinedTextField(
                    value = port.toString(),
                    onValueChange = {},
                    readOnly = true,
                    label = { Text("Port") },
                    singleLine = true,
                    textStyle = MonoStyle,
                    modifier = Modifier.weight(1f),
                )
            }
            Spacer(Modifier.height(10.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(
                    value = apn,
                    onValueChange = onApnChange,
                    label = { Text("APN") },
                    singleLine = true,
                    textStyle = MonoStyle,
                    modifier = Modifier.weight(1f),
                )
                OutlinedTextField(
                    value = lowVolts,
                    onValueChange = onLowVChange,
                    label = { Text("Low-V (V)") },
                    singleLine = true,
                    textStyle = MonoStyle,
                    modifier = Modifier.weight(1f),
                )
            }

            Spacer(Modifier.height(16.dp))
            Text("COMMANDS", style = MaterialTheme.typography.labelSmall, color = FleetStatus.muted)
            Spacer(Modifier.height(8.dp))
            commands.chunked(2).forEach { row ->
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    row.forEach { (label, command) ->
                        AssistChip(
                            onClick = { lastCommand = command },
                            label = { Text(label, style = MaterialTheme.typography.labelMedium) },
                            modifier = Modifier.weight(1f),
                        )
                    }
                    if (row.size == 1) Spacer(Modifier.weight(1f))
                }
                Spacer(Modifier.height(6.dp))
            }

            Spacer(Modifier.height(14.dp))
            Card(
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant),
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(Modifier.padding(14.dp)) {
                    Text("Command to send", style = MaterialTheme.typography.labelMedium, color = FleetStatus.muted)
                    Spacer(Modifier.height(6.dp))
                    Text(
                        lastCommand ?: SmsCommands.tcpServer(resolvedHost, port),
                        style = MonoStyle,
                        color = MaterialTheme.colorScheme.primary,
                    )
                }
            }

            Spacer(Modifier.height(14.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                val command = lastCommand ?: SmsCommands.tcpServer(resolvedHost, port)
                Button(
                    onClick = {
                        val intent = Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:")).apply {
                            putExtra("sms_body", command)
                        }
                        runCatching { context.startActivity(intent) }
                        onSent()
                    },
                    modifier = Modifier.weight(1f).height(48.dp),
                    shape = RoundedCornerShape(10.dp),
                ) {
                    Icon(Icons.Filled.Send, null, modifier = Modifier.height(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text("Send SMS")
                }
                TextButton(
                    onClick = { clipboard.setText(AnnotatedString(command)) },
                    modifier = Modifier.height(48.dp),
                ) {
                    Icon(Icons.Filled.ContentCopy, null, modifier = Modifier.height(16.dp))
                    Spacer(Modifier.width(6.dp))
                    Text("Copy")
                }
            }
            Spacer(Modifier.height(8.dp))
            Text(
                "Tip: after *TCP1#…* the dashcam reboots and dials the PC. Keep the dashboard open to watch it register.",
                style = MaterialTheme.typography.bodySmall,
                color = FleetStatus.muted,
            )
        }
    }
}
