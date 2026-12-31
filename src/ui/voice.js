// WebRTC peer-to-peer audio mesh for Sheng Ji Online (升级联机版).
// Supports 4-player and 6-player rooms (up to 5 peers per client), STUN + Cloudflare Realtime TURN,
// echo cancellation/noise suppression/AGC, speaking level indicators, and iOS Safari audio unlock.

const FALLBACK_ICE_SERVERS = [
  { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:443"] },
];

export function isWeChatBrowser() {
  return typeof navigator !== "undefined" && /MicroMessenger/i.test(navigator.userAgent || "");
}

export class VoiceManager {
  constructor({ apiBase, sendMsg, onStateChange, onSpeakingChange, onError }) {
    this.apiBase = apiBase;
    this.sendMsg = sendMsg;
    this.onStateChange = onStateChange || (() => {});
    this.onSpeakingChange = onSpeakingChange || (() => {});
    this.onError = onError || (() => {});

    this.joined = false;
    this.joining = false;
    this.muted = false;
    this.speakerOn = true;
    this.needsRejoinTap = false;
    this.hasTurn = false;

    this.roomCode = null;
    this.token = null;
    this.mySeat = -1;
    this.lastSeats = [];

    this.localStream = null;
    this.iceServers = FALLBACK_ICE_SERVERS;
    this.iceFetchedAt = 0;

    // peerSeat -> { pc, audioEl, pendingIce: [], remoteStream, analyser, dataBuf, speaking, lastLoudAt }
    this.peers = new Map();

    // AudioContext & local speaking analyser
    this.audioCtx = null;
    this.localAnalyser = null;
    this.localDataBuf = null;
    this.localSpeaking = false;
    this.localLastLoudAt = 0;
    this.meterTimer = null;

    this.audioContainer = null;
  }

  ensureAudioContainer() {
    if (this.audioContainer) return this.audioContainer;
    const div = document.createElement("div");
    div.id = "voiceAudioContainer";
    div.style.cssText = "position:fixed;width:0;height:0;overflow:hidden;pointer-events:none;opacity:0;";
    document.body.appendChild(div);
    this.audioContainer = div;
    return div;
  }

  ensureAudioContext() {
    if (!this.audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) this.audioCtx = new AC();
    }
    if (this.audioCtx && this.audioCtx.state === "suspended") {
      this.audioCtx.resume().catch(() => {});
    }
    return this.audioCtx;
  }

  async fetchIceServers(roomCode, token) {
    // Cache short-lived credentials for up to 40 minutes (TTL is 60 min)
    if (this.iceFetchedAt && Date.now() - this.iceFetchedAt < 40 * 60 * 1000 && this.roomCode === roomCode) {
      return this.iceServers;
    }
    try {
      const resp = await fetch(`${this.apiBase}/api/rooms/${encodeURIComponent(roomCode)}/voice-ice`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      if (resp.ok) {
        const data = await resp.json().catch(() => ({}));
        if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
          this.iceServers = data.iceServers;
          this.hasTurn = !!data.hasTurn;
          this.iceFetchedAt = Date.now();
          return this.iceServers;
        }
      }
    } catch {
      // Fallback to public STUN
    }
    this.iceServers = FALLBACK_ICE_SERVERS;
    this.hasTurn = false;
    return this.iceServers;
  }

  async join({ roomCode, token, mySeat, seats, silentAuto = false }) {
    if (this.joined || this.joining) return true;
    if (!roomCode || !token || mySeat < 0) return false;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      if (!silentAuto) this.onError("voice_unsupported");
      return false;
    }

    this.joining = true;
    this.roomCode = roomCode;
    this.token = token;
    this.mySeat = mySeat;
    this.lastSeats = seats || [];
    this.onStateChange();

    try {
      // Unlock AudioContext inside user gesture (for iOS Safari)
      this.ensureAudioContext();

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });

      this.localStream = stream;
      this.muted = false;
      this.needsRejoinTap = false;

      await this.fetchIceServers(roomCode, token);

      this.joined = true;
      this.joining = false;
      this.setupLocalAnalyser();
      this.startSpeakingMeter();

      // Announce voice join to room
      this.sendMsg({ type: "voice_state", joined: true, muted: this.muted });
      this.syncPeers(this.lastSeats, this.mySeat);
      this.onStateChange();
      return true;
    } catch (err) {
      this.joining = false;
      if (silentAuto) {
        // iOS Safari may block mic/audio without a direct user tap after reload
        this.needsRejoinTap = true;
        this.onStateChange();
        return false;
      }
      const name = err && err.name ? err.name : "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        this.onError("voice_permission_denied");
      } else {
        this.onError("voice_failed");
      }
      this.onStateChange();
      return false;
    }
  }

  leave({ notifyServer = true } = {}) {
    const wasJoined = this.joined;
    this.joined = false;
    this.joining = false;
    this.muted = false;
    this.needsRejoinTap = false;

    this.stopSpeakingMeter();

    if (this.localSpeaking && this.mySeat >= 0) {
      this.localSpeaking = false;
      this.onSpeakingChange(this.mySeat, false);
    }

    for (const seat of Array.from(this.peers.keys())) {
      this.closePeer(seat);
    }
    this.peers.clear();

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        try { track.stop(); } catch {}
      }
      this.localStream = null;
    }
    this.localAnalyser = null;
    this.localDataBuf = null;

    if (wasJoined && notifyServer) {
      this.sendMsg({ type: "voice_state", joined: false, muted: false });
    }
    this.onStateChange();
  }

  toggleMute() {
    if (!this.joined || !this.localStream) return;
    this.muted = !this.muted;
    for (const track of this.localStream.getAudioTracks()) {
      track.enabled = !this.muted;
    }
    if (this.muted && this.localSpeaking && this.mySeat >= 0) {
      this.localSpeaking = false;
      this.onSpeakingChange(this.mySeat, false);
    }
    this.sendMsg({ type: "voice_state", joined: true, muted: this.muted });
    this.onStateChange();
  }

  toggleSpeaker() {
    this.speakerOn = !this.speakerOn;
    for (const peer of this.peers.values()) {
      if (peer.audioEl) {
        peer.audioEl.muted = !this.speakerOn;
        if (this.speakerOn) peer.audioEl.play().catch(() => {});
      }
    }
    this.onStateChange();
  }

  /**
   * Reconcile RTCPeerConnections against the room's current seats list.
   * Safe to call on every state broadcast.
   */
  syncPeers(seats, mySeat) {
    this.lastSeats = seats || [];
    const seatChanged = this.mySeat !== -1 && mySeat !== this.mySeat;
    this.mySeat = mySeat;

    if (!this.joined) return;

    // If I switched seats in the lobby, rebuild peer mesh cleanly under new seat index
    if (seatChanged) {
      for (const seat of Array.from(this.peers.keys())) {
        this.closePeer(seat);
      }
    }

    const activeVoiceSeats = new Set();
    for (const s of this.lastSeats) {
      if (s.seat === mySeat) continue;
      if (s.type === "human" && s.connected && s.voiceJoined) {
        activeVoiceSeats.add(s.seat);
      }
    }

    // Close peers who left voice, disconnected, or were kicked
    for (const seat of Array.from(this.peers.keys())) {
      if (!activeVoiceSeats.has(seat)) {
        this.closePeer(seat);
      }
    }

    // Open connections to newly voice-joined peers
    for (const peerSeat of activeVoiceSeats) {
      if (!this.peers.has(peerSeat)) {
        this.createPeer(peerSeat, mySeat < peerSeat);
      }
    }
  }

  createPeer(peerSeat, isOfferer) {
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const entry = {
      pc,
      audioEl: null,
      remoteStream: null,
      pendingIce: [],
      analyser: null,
      dataBuf: null,
      speaking: false,
      lastLoudAt: 0,
      restarted: false,
    };
    this.peers.set(peerSeat, entry);

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        pc.addTrack(track, this.localStream);
      }
    }

    pc.onicecandidate = (ev) => {
      if (ev.candidate && this.joined) {
        this.sendMsg({
          type: "voice_signal",
          toSeat: peerSeat,
          signalType: "ice",
          payload: ev.candidate.toJSON ? ev.candidate.toJSON() : ev.candidate,
        });
      }
    };

    pc.ontrack = (ev) => {
      const stream = (ev.streams && ev.streams[0]) || new MediaStream([ev.track]);
      entry.remoteStream = stream;
      this.attachRemoteAudio(peerSeat, entry, stream);
      this.setupRemoteAnalyser(entry, stream);
      this.onStateChange();
    };

    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      if (st === "failed" && !entry.restarted && this.joined) {
        entry.restarted = true;
        if (this.mySeat < peerSeat) {
          this.sendOffer(peerSeat, entry, { iceRestart: true });
        }
      }
      this.onStateChange();
    };

    if (isOfferer) {
      this.sendOffer(peerSeat, entry);
    }

    return entry;
  }

  async sendOffer(peerSeat, entry, opts = {}) {
    try {
      const offer = await entry.pc.createOffer(opts);
      await entry.pc.setLocalDescription(offer);
      this.sendMsg({
        type: "voice_signal",
        toSeat: peerSeat,
        signalType: "offer",
        payload: { type: offer.type, sdp: offer.sdp },
      });
    } catch {
      // Peer may have closed mid-negotiation
    }
  }

  async handleSignal({ fromSeat, signalType, payload }) {
    if (!this.joined || fromSeat === this.mySeat) return;
    let entry = this.peers.get(fromSeat);
    if (!entry) {
      entry = this.createPeer(fromSeat, false);
    }
    const pc = entry.pc;

    try {
      if (signalType === "offer" && payload) {
        await pc.setRemoteDescription(new RTCSessionDescription(payload));
        await this.flushPendingIce(entry);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.sendMsg({
          type: "voice_signal",
          toSeat: fromSeat,
          signalType: "answer",
          payload: { type: answer.type, sdp: answer.sdp },
        });
      } else if (signalType === "answer" && payload) {
        if (pc.signalingState === "have-local-offer") {
          await pc.setRemoteDescription(new RTCSessionDescription(payload));
          await this.flushPendingIce(entry);
        }
      } else if (signalType === "ice" && payload) {
        if (pc.remoteDescription && pc.remoteDescription.type) {
          await pc.addIceCandidate(new RTCIceCandidate(payload));
        } else {
          entry.pendingIce.push(payload);
        }
      }
    } catch {
      // Ignore stale/out-of-order signaling during reconnects
    }
  }

  async flushPendingIce(entry) {
    while (entry.pendingIce.length > 0) {
      const cand = entry.pendingIce.shift();
      try {
        await entry.pc.addIceCandidate(new RTCIceCandidate(cand));
      } catch {}
    }
  }

  handlePeerLeft(seat) {
    this.closePeer(seat);
    this.onStateChange();
  }

  closePeer(seat) {
    const entry = this.peers.get(seat);
    if (!entry) return;
    this.peers.delete(seat);
    if (entry.speaking) {
      entry.speaking = false;
      this.onSpeakingChange(seat, false);
    }
    try { entry.pc.ontrack = null; entry.pc.onicecandidate = null; entry.pc.onconnectionstatechange = null; entry.pc.close(); } catch {}
    if (entry.audioEl) {
      try {
        entry.audioEl.pause();
        entry.audioEl.srcObject = null;
        entry.audioEl.remove();
      } catch {}
    }
  }

  attachRemoteAudio(peerSeat, entry, stream) {
    const container = this.ensureAudioContainer();
    let audioEl = entry.audioEl;
    if (!audioEl) {
      audioEl = document.createElement("audio");
      audioEl.autoplay = true;
      audioEl.playsInline = true;
      audioEl.setAttribute("playsinline", "");
      audioEl.dataset.peerSeat = String(peerSeat);
      container.appendChild(audioEl);
      entry.audioEl = audioEl;
    }
    audioEl.srcObject = stream;
    audioEl.muted = !this.speakerOn;
    audioEl.play().catch(() => {});
  }

  setupLocalAnalyser() {
    if (!this.localStream) return;
    try {
      const ctx = this.ensureAudioContext();
      if (!ctx) return;
      const src = ctx.createMediaStreamSource(this.localStream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      this.localAnalyser = analyser;
      this.localDataBuf = new Uint8Array(analyser.fftSize);
    } catch {}
  }

  setupRemoteAnalyser(entry, stream) {
    try {
      const ctx = this.ensureAudioContext();
      if (!ctx) return;
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      entry.analyser = analyser;
      entry.dataBuf = new Uint8Array(analyser.fftSize);
    } catch {}
  }

  computeRms(analyser, buf) {
    if (!analyser || !buf) return 0;
    analyser.getByteTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = (buf[i] - 128) / 128;
      sum += v * v;
    }
    return Math.sqrt(sum / buf.length);
  }

  startSpeakingMeter() {
    if (this.meterTimer) return;
    const THRESHOLD = 0.018;
    const HOLD_MS = 380;
    this.meterTimer = setInterval(() => {
      const now = Date.now();
      // Local mic level
      if (this.joined && !this.muted && this.localAnalyser) {
        const rms = this.computeRms(this.localAnalyser, this.localDataBuf);
        if (rms > THRESHOLD) this.localLastLoudAt = now;
        const speaking = now - this.localLastLoudAt < HOLD_MS;
        if (speaking !== this.localSpeaking) {
          this.localSpeaking = speaking;
          if (this.mySeat >= 0) this.onSpeakingChange(this.mySeat, speaking);
        }
      }
      // Remote peer levels
      for (const [seat, entry] of this.peers.entries()) {
        if (!entry.analyser) continue;
        const rms = this.computeRms(entry.analyser, entry.dataBuf);
        if (rms > THRESHOLD) entry.lastLoudAt = now;
        const speaking = now - entry.lastLoudAt < HOLD_MS;
        if (speaking !== entry.speaking) {
          entry.speaking = speaking;
          this.onSpeakingChange(seat, speaking);
        }
      }
    }, 150);
  }

  stopSpeakingMeter() {
    if (this.meterTimer) {
      clearInterval(this.meterTimer);
      this.meterTimer = null;
    }
  }

  getDebugStats() {
    const peerStates = {};
    const remoteTrackSeats = [];
    const speakingSeats = [];
    if (this.localSpeaking && this.mySeat >= 0) speakingSeats.push(this.mySeat);
    for (const [seat, entry] of this.peers.entries()) {
      peerStates[seat] = entry.pc.connectionState;
      if (entry.remoteStream && entry.remoteStream.getAudioTracks().length > 0) {
        remoteTrackSeats.push(seat);
      }
      if (entry.speaking) speakingSeats.push(seat);
    }
    return {
      joined: this.joined,
      muted: this.muted,
      speakerOn: this.speakerOn,
      hasTurn: this.hasTurn,
      needsRejoinTap: this.needsRejoinTap,
      peerStates,
      remoteTrackSeats,
      speakingSeats,
    };
  }
}
