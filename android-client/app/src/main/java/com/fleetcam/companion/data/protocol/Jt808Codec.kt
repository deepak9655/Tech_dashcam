package com.fleetcam.companion.data.protocol

import java.io.ByteArrayOutputStream

/**
 * JT/T 808 framing on the Kotlin side.
 *
 * The Android client never talks 808 directly to the dashcam (the PC gateway
 * owns that socket) but it *does* need the codec for two things:
 *   1. decoding raw packet traces the gateway pushes for the inspector screen;
 *   2. building offline SMS command strings that use the same field semantics.
 * Keeping it here also makes the protocol unit-testable without a device.
 */
object Jt808Codec {

    const val FLAG = 0x7e
    const val ESC = 0x7d

    /** Frame = 7E | header+body+checksum (escaped) | 7E */
    fun encode(msgId: Int, terminalIdBcd: ByteArray, msgSeq: Int, body: ByteArray): ByteArray {
        require(terminalIdBcd.size == 6) { "terminal id must be 6 BCD bytes" }
        val plain = ByteArrayOutputStream(16 + body.size)
        plain.write((msgId ushr 8) and 0xff)
        plain.write(msgId and 0xff)
        val props = body.size and 0x03ff // no encryption, not fragmented
        plain.write((props ushr 8) and 0xff)
        plain.write(props and 0xff)
        plain.write(terminalIdBcd)
        plain.write((msgSeq ushr 8) and 0xff)
        plain.write(msgSeq and 0xff)
        plain.write(body)

        val payload = plain.toByteArray()
        val checksum = xor(payload)
        val withSum = payload + checksum.toByte()

        val out = ByteArrayOutputStream(withSum.size + 2)
        out.write(FLAG)
        for (b in withSum) {
            when (b.toInt() and 0xff) {
                FLAG -> { out.write(ESC); out.write(0x01) }
                ESC -> { out.write(ESC); out.write(0x02) }
                else -> out.write(b.toInt() and 0xff)
            }
        }
        out.write(FLAG)
        return out.toByteArray()
    }

    fun xor(data: ByteArray): Int {
        var x = 0
        for (b in data) x = x xor (b.toInt() and 0xff)
        return x and 0xff
    }

    fun unescape(data: ByteArray): ByteArray {
        val out = ByteArrayOutputStream(data.size)
        var i = 0
        while (i < data.size) {
            val b = data[i].toInt() and 0xff
            if (b == ESC && i + 1 < data.size) {
                when (data[i + 1].toInt() and 0xff) {
                    0x01 -> { out.write(FLAG); i += 2 }
                    0x02 -> { out.write(ESC); i += 2 }
                    else -> { out.write(b); i++ }
                }
            } else {
                out.write(b)
                i++
            }
        }
        return out.toByteArray()
    }

    /** BCD helper — 6-byte terminal ids are packed digits. */
    fun terminalIdToBcd(digits: String): ByteArray {
        val clean = digits.filter { it.isDigit() }
        val padded = if (clean.length % 2 == 0) clean else clean + "F"
        val out = ByteArray(padded.length / 2)
        for (i in out.indices) {
            val hi = Character.digit(padded[i * 2], 16)
            val lo = Character.digit(padded[i * 2 + 1], 16)
            out[i] = (((if (hi < 0) 0 else hi) shl 4) or (if (lo < 0) 0 else lo)).toByte()
        }
        return out
    }

    fun bcdToTerminalId(bcd: ByteArray): String =
        bcd.joinToString("") { "%02X".format(it.toInt() and 0xff) }
            .replace("F", "0")
            .padStart(12, '0')

    /** Extract complete unescaped frames from a stream buffer (same rules as the PC). */
    fun splitFrames(buffer: ByteArray): Pair<List<ByteArray>, ByteArray> {
        val frames = mutableListOf<ByteArray>()
        var cursor = 0
        while (cursor < buffer.size) {
            val start = indexOfFlag(buffer, cursor)
            if (start < 0) return frames to ByteArray(0)
            var i = start + 1
            var end = -1
            while (i < buffer.size) {
                val b = buffer[i].toInt() and 0xff
                if (b == ESC) { i += 2; continue }
                if (b == FLAG) { end = i; break }
                i++
            }
            if (end < 0) return frames to buffer.copyOfRange(start, buffer.size)
            frames += unescape(buffer.copyOfRange(start + 1, end))
            cursor = end + 1
        }
        return frames to ByteArray(0)
    }

    private fun indexOfFlag(buf: ByteArray, from: Int): Int {
        for (i in from until buf.size) if (buf[i].toInt() and 0xff == FLAG) return i
        return -1
    }

    /** Compact description used by the inspector list. */
    fun describe(msgId: Int): String = when (msgId) {
        0x0002 -> "Heartbeat"
        0x0100 -> "Register"
        0x0102 -> "Auth"
        0x0200 -> "LocationReport"
        0x8100 -> "RegisterReply"
        0x8103 -> "SetTerminalParams"
        0x0104 -> "QueryTerminalParamsReply"
        0x8105 -> "TerminalControl"
        0x9101 -> "StartRealtimeAV"
        0x9102 -> "ControlRealtimeAV"
        0x9105 -> "RealtimeAVStatus"
        0x9201 -> "PlaybackRequest"
        0x9202 -> "PlaybackControl"
        0x9205 -> "ResourceListQuery"
        0x1205 -> "ResourceListReply"
        else -> "0x%04X".format(msgId)
    }
}

/**
 * JT/T 1078 header math. The Android app receives *demuxed, remuxed* streams
 * from MediaMTX, but the packet inspector screen renders raw headers pushed by
 * the gateway, so the parser is kept for parity and for offline analysis of
 * captured `.pcap`/hex dumps.
 */
object Jt1078Codec {
    val MAGIC = byteArrayOf(0x30, 0x31, 0x63, 0x64)

    data class Header(
        val kind: String,
        val channel: Int,
        val sequence: Int,
        val timestamp: Long,
        val dataType: Int,
        val subpackage: Int,
        val bodyLength: Int,
        val headerLength: Int,
    )

    fun isMagic(buf: ByteArray, offset: Int = 0): Boolean {
        if (buf.size < offset + 4) return false
        for (i in 0 until 4) if (buf[offset + i] != MAGIC[i]) return false
        return true
    }

    /** Parses a 30-byte video header or 26/28-byte audio header. */
    fun parseHeader(buf: ByteArray, offset: Int = 0): Header? {
        if (!isMagic(buf, offset) || buf.size < offset + 20) return null
        var p = offset + 4 + 12 // magic + RTP fixed header
        if (p + 8 > buf.size) return null
        val union = buf[p].toInt() and 0xff
        val dataType = (union ushr 4) and 0x0f
        val subpackage = union and 0x0f
        val isVideo = dataType <= 2
        return if (isVideo) {
            p += 1
            val seq = ((buf[p].toInt() and 0xff) shl 8) or (buf[p + 1].toInt() and 0xff)
            p += 2
            val channel = buf[p].toInt() and 0xff
            p += 1
            val type = buf[p].toInt() and 0xff
            p += 1
            val ts = readUInt32(buf, p)
            p += 4
            p += 4 // last I-frame time
            val len = ((buf[p].toInt() and 0xff) shl 8) or (buf[p + 1].toInt() and 0xff)
            Header("video", channel, seq, ts, type, subpackage, len, p + 2 - offset)
        } else {
            p += 2 // type + format nibbles
            val seq = ((buf[p].toInt() and 0xff) shl 8) or (buf[p + 1].toInt() and 0xff)
            p += 2
            val channel = buf[p].toInt() and 0xff
            p += 1
            val type = buf[p].toInt() and 0xff
            p += 1
            val ts = readUInt32(buf, p)
            p += 4
            val len = ((buf[p].toInt() and 0xff) shl 8) or (buf[p + 1].toInt() and 0xff)
            Header("audio", channel, seq, ts, type, subpackage, len, p + 2 - offset)
        }
    }

    private fun readUInt32(buf: ByteArray, offset: Int): Long =
        ((buf[offset].toLong() and 0xff) shl 24) or
            ((buf[offset + 1].toLong() and 0xff) shl 16) or
            ((buf[offset + 2].toLong() and 0xff) shl 8) or
            (buf[offset + 3].toLong() and 0xff)
}

/** Helpers for the SMS configurator (the strings the T98 understands). */
object SmsCommands {
    fun tcpServer(host: String, port: Int): String = "*TCP1#$host,$port*"
    fun apn(apn: String): String = "*APN#$apn*"
    fun lowVoltage(volts: Double): String = "*lowV#${"%.1f".format(volts)}*"
    fun getInfo(): String = "*getinfo#gprs*"
    fun reboot(): String = "*reboot#1*"
    fun stream(channel: Int = 1, quality: Int = 1): String = "*video#$channel,$quality,0#stream*"

    /** Normalises a typed host that may include a scheme or trailing slash. */
    fun cleanHost(input: String): String =
        input.trim()
            .removePrefix("http://").removePrefix("https://").removePrefix("rtsp://").removePrefix("ws://")
            .substringBefore('/')
            .substringBefore(':')
            .ifBlank { "192.168.1.20" }
}
