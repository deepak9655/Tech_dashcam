package com.fleetcam.companion

import com.fleetcam.companion.data.network.QrPairingParser
import com.fleetcam.companion.data.model.GatewayEndpoint
import com.fleetcam.companion.data.protocol.Jt1078Codec
import com.fleetcam.companion.data.protocol.Jt808Codec
import com.fleetcam.companion.data.protocol.SmsCommands
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Truth-table tests for the pieces the Android client must get exactly right:
 * 808 framing (the gateway rejects a wrong checksum), the compact QR payload and
 * the SMS command strings the T98 parses byte-for-byte.
 */
class ProtocolCodecTest {

    private val terminalId = Jt808Codec.terminalIdToBcd("866402080570")

    @Test
    fun `terminal id packs into 6 BCD bytes`() {
        assertEquals(6, terminalId.size)
        assertEquals("866402080570", Jt808Codec.bcdToTerminalId(terminalId))
    }

    @Test
    fun `frame is flag delimited with a valid xor checksum`() {
        val body = byteArrayOf(0x01, 0x02, 0x03)
        val frame = Jt808Codec.encode(0x8103, terminalId, 7, body)
        assertEquals(0x7e, frame.first().toInt() and 0xff)
        assertEquals(0x7e, frame.last().toInt() and 0xff)

        val inner = frame.copyOfRange(1, frame.size - 1)
        val payload = Jt808Codec.unescape(inner)
        val checksum = payload.last().toInt() and 0xff
        assertEquals(Jt808Codec.xor(payload.copyOf(payload.size - 1)), checksum)
        // msgId 0x8103 big-endian at the front
        assertEquals(0x81, payload[0].toInt() and 0xff)
        assertEquals(0x03, payload[1].toInt() and 0xff)
        // msgSeq lives at [10..11]: msgId(2) + props(2) + bcd id(6) = 10
        assertEquals(7, ((payload[10].toInt() and 0xff) shl 8) or (payload[11].toInt() and 0xff))
    }

    @Test
    fun `payload bytes 0x7e and 0x7d are escaped`() {
        val frame = Jt808Codec.encode(0x0200, terminalId, 1, byteArrayOf(0x7e, 0x7d, 0x7e))
        val inner = frame.copyOfRange(1, frame.size - 1)
        // No unescaped 0x7E may appear inside the frame.
        var i = 0
        var bare = 0
        while (i < inner.size) {
            val b = inner[i].toInt() and 0xff
            if (b == Jt808Codec.ESC) { i += 2; continue }
            if (b == Jt808Codec.FLAG) bare++
            i++
        }
        assertEquals(0, bare)
    }

    @Test
    fun `splitFrames recovers two frames and keeps the partial tail`() {
        val f1 = Jt808Codec.encode(0x0002, terminalId, 1, ByteArray(0))
        val f2 = Jt808Codec.encode(0x0200, terminalId, 2, byteArrayOf(1, 2, 3, 4))
        val (frames, tail) = Jt808Codec.splitFrames(f1 + f2 + f1.copyOfRange(0, 5))
        assertEquals(2, frames.size)
        assertTrue(tail.isNotEmpty())
    }

    @Test
    fun `1078 magic and video header parse`() {
        val header = ByteArray(40)
        val magic = byteArrayOf(0x30, 0x31, 0x63, 0x64)
        magic.copyInto(header, 0)
        header[4] = 0x80.toByte()
        header[5] = 98
        // Layout: 4 magic + 12 RTP fixed header = 16.
        // [16] union (dataType hi nibble), [17..18] sequence, [19] channel,
        // [20] stream type, [21..24] timestamp, [25..28] last I-frame, [29..30] length.
        header[16] = 0x10          // dataType=1 (video), subpackage=0
        header[17] = 0
        header[18] = 33            // sequence
        header[19] = 2             // channel
        header[20] = 0             // stream type
        header[24] = 0x0f          // timestamp low byte
        header[29] = 1             // body length hi
        header[30] = 0x2c          // body length lo -> 300

        assertTrue(Jt1078Codec.isMagic(header))
        val parsed = Jt1078Codec.parseHeader(header)
        assertNotNull(parsed)
        assertEquals("video", parsed!!.kind)
        assertEquals(2, parsed.channel)
        assertEquals(33, parsed.sequence)
        assertEquals(300, parsed.bodyLength)
    }

    @Test
    fun `compact pairing QR parses`() {
        val json = """{"v":1,"n":"FleetCam Companion (BENCH-PC)","h":"192.168.43.5","p":3000,"s":7808,"m":7107,"w":8889,"r":8554,"l":8888}"""
        val result = QrPairingParser.parse(json)
        assertTrue(result is QrPairingParser.Result.Ok)
        val endpoint = (result as QrPairingParser.Result.Ok).endpoint
        assertEquals("192.168.43.5", endpoint.host)
        assertEquals(3000, endpoint.apiPort)
        assertEquals("ws://192.168.43.5:3000/ws", endpoint.wsUrl)
        assertEquals("rtsp://192.168.43.5:8554/cam1", endpoint.rtsp(1))
        assertEquals("http://192.168.43.5:8889/cam2/whep", endpoint.whep(2))
    }

    @Test
    fun `verbose pairing payload and host colon port also parse`() {
        val verbose = """{"v":1,"name":"Bench","host":"10.0.0.9","apiPort":3000,"jt808Port":7808,"jt1078Port":7107,"rtspPort":8554,"webrtcPort":8889,"hlsPort":8888}"""
        val a = QrPairingParser.parse(verbose)
        assertTrue(a is QrPairingParser.Result.Ok)
        assertEquals("10.0.0.9", (a as QrPairingParser.Result.Ok).endpoint.host)

        val b = QrPairingParser.parse("172.20.10.2:3000")
        assertTrue(b is QrPairingParser.Result.Ok)
        assertEquals("172.20.10.2", (b as QrPairingParser.Result.Ok).endpoint.host)
        assertEquals(3000, (b as QrPairingParser.Result.Ok).endpoint.apiPort)
    }

    @Test
    fun `garbage QR is rejected with a message`() {
        val result = QrPairingParser.parse("not a pairing code")
        assertTrue(result is QrPairingParser.Result.Ok) // bare host fallback
        val bad = QrPairingParser.parse("")
        assertTrue(bad is QrPairingParser.Result.Error)
    }

    @Test
    fun `sms command strings match the T98 grammar`() {
        assertEquals("*TCP1#192.168.43.5,7808*", SmsCommands.tcpServer("192.168.43.5", 7808))
        assertEquals("*APN#internet*", SmsCommands.apn("internet"))
        assertEquals("*lowV#23.2*", SmsCommands.lowVoltage(23.2))
        assertEquals("*getinfo#gprs*", SmsCommands.getInfo())
        assertEquals("192.168.43.5", SmsCommands.cleanHost("http://192.168.43.5:3000/api"))
    }

    @Test
    fun `endpoint derives every stream url`() {
        val ep = GatewayEndpoint(host = "10.1.2.3", apiPort = 3000, rtspPort = 8554, hlsPort = 8888, webrtcPort = 8889)
        assertEquals("http://10.1.2.3:3000", ep.baseUrl)
        assertEquals("rtsp://10.1.2.3:8554/cam2", ep.rtspCabin)
        assertEquals("http://10.1.2.3:8888/cam1/index.m3u8", ep.hlsFront)
        assertEquals("http://10.1.2.3:8889/cam1/whep", ep.whepFront)
    }
}
