package com.fleetcam.companion.ui.media

import android.content.Context
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.rtsp.RtspMediaSource
import com.fleetcam.companion.data.model.GatewayEndpoint
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.MediaStreamTrack
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpReceiver
import org.webrtc.RtpTransceiver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceViewRenderer
import org.webrtc.VideoTrack
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * RTSP player (ExoPlayer / Media3).
 *
 * This is the primary path for the Android client: MediaMTX serves `cam1` and
 * `cam2` over RTSP with hardware H.265 decoding, which on mid-range phones is
 * measurably cheaper than WebRTC and needs no SDP juggling.  The surface is
 * supplied by the Compose UI through [attachSurface].
 */
@OptIn(UnstableApi::class)
class RtspPlayer(private val context: Context) {

    var onState: ((String) -> Unit)? = null
    var onError: ((String) -> Unit)? = null
    var onVideoSize: ((Int, Int) -> Unit)? = null

    private var player: ExoPlayer? = null

    fun start(url: String) {
        stop()
        // Low-latency load control: a 500 ms buffer keeps glass-to-glass under a
        // second on a good 4G link without stalling constantly.
        val loadControl = DefaultLoadControl.Builder()
            .setBufferDurationsMs(
                800,   // min buffer
                1_500, // max buffer
                300,   // playback buffer for rebuffer
                500,   // rebuffer after
            )
            .build()

        val exo = ExoPlayer.Builder(context)
            .setLoadControl(loadControl)
            .setSeekBackIncrementMs(5_000)
            .build()

        val source = RtspMediaSource.Factory()
            .setForceUseRtpTcp(true) // survives NAT/firewalls where UDP is blocked
            .setTimeoutMs(8_000)
            .createMediaSource(MediaItem.fromUri(url))

        exo.setMediaSource(source)
        exo.repeatMode = Player.REPEAT_MODE_OFF
        exo.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(state: Int) {
                onState?.invoke(
                    when (state) {
                        Player.STATE_BUFFERING -> "BUFFERING"
                        Player.STATE_READY -> "PLAYING"
                        Player.STATE_ENDED -> "ENDED"
                        else -> "IDLE"
                    },
                )
            }

            override fun onVideoSizeChanged(size: androidx.media3.common.VideoSize) {
                onVideoSize?.invoke(size.width, size.height)
            }

            override fun onPlayerError(error: androidx.media3.common.PlaybackException) {
                onError?.invoke(error.errorCodeName + ": " + (error.message ?: ""))
            }
        })
        exo.prepare()
        exo.playWhenReady = true
        player = exo
    }

    fun attachSurface(surfaceView: android.view.SurfaceView) {
        player?.setVideoSurfaceView(surfaceView)
    }

    fun setMuted(muted: Boolean) {
        player?.volume = if (muted) 0f else 1f
    }

    fun pause() = player?.pause()
    fun resume() = player?.play()

    /**
     * Media3 exposes no decoded-frame getter, so there is nothing to grab here.
     * The app takes snapshots gateway-side (`POST /api/snapshot`, which cuts the
     * frame from the demuxer's keyframe buffer) or from the live Compose view.
     */
    fun snapshot(): android.graphics.Bitmap? = null

    fun stop() {
        player?.release()
        player = null
    }

    val isPlaying: Boolean get() = player?.isPlaying == true
}

/**
 * WebRTC (WHEP) player for MediaMTX.
 *
 * MediaMTX exposes WHEP at `/camN/whep`: post an SDP offer, apply the answer.
 * Used when the RTSP path stalls (some ROMs throttle TCP RTSP) or when the
 * technician explicitly picks "WebRTC" in the stream settings.
 */
class WhepPlayer(
    private val context: Context,
    private val endpointProvider: () -> GatewayEndpoint?,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val http = OkHttpClient.Builder()
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()

    private var factory: PeerConnectionFactory? = null
    private var peerConnection: PeerConnection? = null
    private var eglBase: EglBase? = null
    private var renderer: SurfaceViewRenderer? = null
    private var videoTrack: VideoTrack? = null
    private var sessionUrl: String? = null
    private var postJob: Job? = null
    private val closed = AtomicBoolean(false)

    var onState: ((String) -> Unit)? = null
    var onError: ((String) -> Unit)? = null

    fun attach(renderer: SurfaceViewRenderer) {
        this.renderer = renderer
        if (eglBase == null) {
            eglBase = EglBase.create()
            renderer.init(eglBase!!.eglBaseContext, null)
            renderer.setEnableHardwareScaler(true)
            renderer.setMirror(false)
        }
        videoTrack?.addSink(renderer)
    }

    fun start(channel: Int) {
        val endpoint = endpointProvider() ?: run {
            onError?.invoke("Not paired")
            return
        }
        closed.set(false)
        initFactory()
        val iceServers = listOf(
            PeerConnection.IceServer.builder("stun:stun.l.google.com:19302").createIceServer(),
        )
        val config = PeerConnection.RTCConfiguration(iceServers).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
        }
        // createPeerConnection is nullable in the WebRTC API; treat a null as a
        // fatal setup error rather than letting `pc.` calls fail to compile.
        val pc: PeerConnection = factory?.createPeerConnection(config, object : PeerConnection.Observer {
            override fun onIceCandidate(candidate: IceCandidate) {
                // MediaMTX does not trickle ICE; candidates ride in the offer.
            }
            override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>?) = Unit
            override fun onSignalingChange(state: PeerConnection.SignalingState?) = Unit
            override fun onIceConnectionChange(state: PeerConnection.IceConnectionState?) {
                onState?.invoke(state?.name ?: "UNKNOWN")
                if (state == PeerConnection.IceConnectionState.FAILED) {
                    onError?.invoke("WebRTC ICE failed — try RTSP instead")
                }
            }
            override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit
            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState?) = Unit
            override fun onAddStream(stream: MediaStream?) {
                stream?.videoTracks?.firstOrNull()?.let(::bindTrack)
            }
            override fun onAddTrack(receiver: RtpReceiver?, streams: Array<out MediaStream>?) {
                (receiver?.track() as? VideoTrack)?.let(::bindTrack)
            }
            override fun onRemoveStream(stream: MediaStream?) = Unit
            override fun onDataChannel(channel: org.webrtc.DataChannel?) = Unit
            override fun onRenegotiationNeeded() = Unit
        }) ?: run {
            onError?.invoke("Could not create the WebRTC peer connection")
            return
        }
        peerConnection = pc

        // RECV_ONLY transceivers must exist before the offer, otherwise the SDP
        // has no m-lines for MediaMTX's tracks to attach to.
        val recvOnly = RtpTransceiver.RtpTransceiverInit(
            RtpTransceiver.RtpTransceiverDirection.RECV_ONLY,
        )
        // `pc` is captured by the offer callback below, so keep a non-null local
        // of the assigned value instead of reading the nullable property back.
        val conn: PeerConnection = pc
        conn.addTransceiver(MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO, recvOnly)
        conn.addTransceiver(MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO, recvOnly)

        conn.createOffer(object : SdpObserverAdapter() {
            // SdpObserver declares nullable parameters; the overrides must match.
            override fun onCreateSuccess(desc: SessionDescription?) {
                if (desc == null) {
                    onError?.invoke("Offer failed: empty SDP")
                    return
                }
                conn.setLocalDescription(SdpObserverAdapter(), desc)
                waitForIceThenPost(endpoint.whep(channel), conn)
            }

            override fun onCreateFailure(error: String?) {
                onError?.invoke("Offer failed: $error")
            }
        }, MediaConstraints())
    }

    private fun waitForIceThenPost(url: String, pc: PeerConnection) {
        postJob?.cancel()
        postJob = scope.launch {
            val deadline = System.currentTimeMillis() + 3_000
            while (pc.iceGatheringState() != PeerConnection.IceGatheringState.COMPLETE && System.currentTimeMillis() < deadline) {
                kotlinx.coroutines.delay(150)
            }
            if (closed.get()) return@launch
            val offer = pc.localDescription ?: return@launch
            runCatching {
                val request = Request.Builder()
                    .url(url)
                    .post(offer.description.toRequestBody("application/sdp".toMediaType()))
                    .build()
                http.newCall(request).execute().use { response ->
                    val sdp = response.body?.string().orEmpty()
                    if (!response.isSuccessful) throw IllegalStateException("WHEP ${response.code}: ${sdp.take(160)}")
                    sessionUrl = response.header("Location")
                    withContext(Dispatchers.Main) {
                        pc.setRemoteDescription(SdpObserverAdapter(), SessionDescription(SessionDescription.Type.ANSWER, sdp))
                        onState?.invoke("CONNECTED")
                    }
                }
            }.onFailure { onError?.invoke(it.message ?: "WHEP failed") }
        }
    }

    private fun bindTrack(track: VideoTrack) {
        videoTrack = track
        renderer?.let { track.addSink(it) }
    }

    private fun initFactory() {
        if (factory != null) return
        PeerConnectionFactory.initialize(
            PeerConnectionFactory.InitializationOptions.builder(context)
                .setEnableInternalTracer(false)
                .createInitializationOptions(),
        )
        factory = PeerConnectionFactory.builder()
            .setVideoDecoderFactory(DefaultVideoDecoderFactory(eglBase?.eglBaseContext))
            .createPeerConnectionFactory()
    }

    fun stop() {
        closed.set(true)
        postJob?.cancel()
        videoTrack?.let { track -> renderer?.let { track.removeSink(it) } }
        videoTrack = null
        peerConnection?.close()
        peerConnection = null
        // Tell MediaMTX we are done so it can release the session.
        sessionUrl?.let { location ->
            scope.launch { runCatching { http.newCall(Request.Builder().url(location).delete().build()).execute().close() } }
        }
        sessionUrl = null
    }

    fun release() {
        stop()
        renderer?.release()
        renderer = null
        factory?.dispose()
        factory = null
        eglBase?.release()
        eglBase = null
    }

    private open class SdpObserverAdapter : org.webrtc.SdpObserver {
        override fun onCreateSuccess(desc: SessionDescription?) = Unit
        override fun onSetSuccess() = Unit
        override fun onCreateFailure(error: String?) = Unit
        override fun onSetFailure(error: String?) = Unit
    }
}

/** Shared ExoPlayer builder so live and playback screens stay consistent. */
@OptIn(UnstableApi::class)
fun buildLowLatencyPlayer(context: Context): ExoPlayer = ExoPlayer.Builder(context)
    .setLoadControl(
        DefaultLoadControl.Builder()
            .setBufferDurationsMs(800, 1_500, 300, 500)
            .setPrioritizeTimeOverSizeThresholds(true)
            .build(),
    )
    .build()

/** Used by the playback screen to seek precisely inside a clip. */
@OptIn(UnstableApi::class)
fun ExoPlayer.seekToMillis(ms: Long) {
    seekTo(ms.coerceAtLeast(0))
}

@Suppress("unused")
private val cRef = C.TIME_UNSET
