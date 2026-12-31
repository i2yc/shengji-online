// WebRTC peer-to-peer audio mesh for Sheng Ji Online (升级联机版).
// Supports 4-player and 6-player rooms (up to 5 peers per client), STUN + Cloudflare Realtime TURN,
// echo cancellation/noise suppression/AGC, speaking indicators, and iOS Safari playback unlock.
//
// iOS Safari notes (remote audio playback):
//  - A remote <audio> element may only start playing if that element was first played during a user
//    gesture. We pre-create a pool of <audio> elements and unlock them with play() inside the
//    Join Voice tap, then reuse those same elements for remote tracks that arrive later.
//  - createMediaStreamSource(remoteStream) on iOS can silence the <audio> element playing that
//    stream, so remote speaking levels come from RTCRtpReceiver.getSynchronizationSources()/getStats.
//  - If element playback still fails, remote audio is routed through an unlocked AudioContext and a
//    "点击开启声音 / Tap to enable sound" button is shown; any user tap retries playback.

const FALLBACK_ICE_SERVERS = [
  { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:443"] },
];

const POOL_SIZE = 5;

export function isWeChatBrowser() {
  return typeof navigator !== "undefined" && /MicroMessenger/i.test(navigator.userAgent || "");
}

export function isIOS() {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return /iP(hone|ad|od)/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function makeSilentWavUrl() {
  const sampleRate = 8000;
  const samples = 1600; // 0.2 s
  const dataSize = samples * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const v = new DataView(buf);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, "RIFF");
  v.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  writeStr(36, "data");
  v.setUint32(40, dataSize, true);
  return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
}

function wantFakeMic() {
  try {
    if (typeof window !== "undefined" && window.__SHENGJI_FAKE_MIC__) return true;
    return new URLSearchParams(location.search).get("fakeMic") === "1";
  } catch {
    return false;
  }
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
    this.playbackBlocked = false;
    this.ios = isIOS();

    this.roomCode = null;
    this.token = null;
    this.mySeat = -1;
    this.lastSeats = [];

    this.localStream = null;
    this.iceServers = FALLBACK_ICE_SERVERS;
    this.iceFetchedAt = 0;

    // peerSeat -> entry
    this.peers = new Map();

    this.audioCtx = null;
    this.localSpeaking = false;
    this.localLastLoudAt = 0;
    this.meterTimer = null;
    this.statsBusy = false;

    this.audioContainer = null;
    this.pool = []; // { el, inUse }
    this.silentUrl = null;
    this.unlocked = false;
    this.gestureHooked = false;
    this.fakeOsc = null;
  }

  ensureAudioContainer() {
    if (this.audioContainer && this.audioContainer.isConnected) return this.audioContainer;
    const div = document.createElement("div");
    div.id = "voiceAudioContainer";
    div.setAttribute("aria-hidden", "true");
    // Visually hidden but NOT display:none (iOS may refuse to play media in display:none elements).
    div.style.cssText =
      "position:fixed;left:0;bottom:0;width:2px;height:2px;overflow:hidden;opacity:0.01;pointer-events:none;z-index:-1;";
    document.body.appendChild(div);
    this.audioContainer = div;
    return div;
  }

  makeAudioElement() {
    const el = document.createElement("audio");
    el.autoplay = true;
    el.playsInline = true;
    el.setAttribute("playsinline", "");
    el.setAttribute("webkit-playsinline", "");
    el.preload = "auto";
    el.controls = false;
    this.ensureAudioContainer().appendChild(el);
    return el;
  }

  ensurePool() {
    while (this.pool.length < POOL_SIZE) {
      this.pool.push({ el: this.makeAudioElement(), inUse: false });
    }
  }

  /**
   * Must be called synchronously inside a user gesture (Join Voice tap).
   * Starts playback on every pooled element so iOS allows later srcObject playback on them.
   */
  unlockPlayback() {
    this.ensurePool();
    if (!this.silentUrl) this.silentUrl = makeSilentWavUrl();
    this.ensureAudioContext();
    for (const slot of this.pool) {
      if (slot.inUse) continue;
      const el = slot.el;
      try {
        el.muted = false;
        el.srcObject = null;
        el.src = this.silentUrl;
        const p = el.play();
        if (p && p.then) {
          p.then(() => { slot.unlocked = true; }).catch(() => { slot.unlocked = false; });
        }
      } catch {}
    }
    this.unlocked = true;
    this.hookGestures();
  }

  hookGestures() {
    if (this.gestureHooked) return;
    this.gestureHooked = true;
    const retry = () => {
      if (!this.joined) return;
      this.resumeContexts();
      this.retryPlayback(false);
    };
    for (const ev of ["touchend", "pointerup", "click"]) {
      document.addEventListener(ev, retry, { capture: true, passive: true });
    }
  }

  ensureAudioContext() {
    if (!this.audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        try { this.audioCtx = new AC(); } catch { this.audioCtx = null; }
      }
    }
    this.resumeContexts();
    return this.audioCtx;
  }

  resumeContexts() {
    if (this.audioCtx && this.audioCtx.state !== "running" && this.audioCtx.state !== "closed") {
      try { this.audioCtx.resume().catch(() => {}); } catch {}
    }
  }

  async fetchIceServers(roomCode, token) {
    if (this.iceFetchedAt && Date.now() - this.iceFetchedAt < 40 * 60 * 1000 && this.roomCode === roomCode) {
      return this.iceServers;
    }
    try {
      const resp = await fetch(this.apiBase + "/api/rooms/" + encodeURIComponent(roomCode) + "/voice-ice", {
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
    } catch {}
    this.iceServers = FALLBACK_ICE_SERVERS;
    this.hasTurn = false;
    return this.iceServers;
  }

  makeFakeMicStream() {
    const ctx = this.ensureAudioContext();
    if (!ctx) throw new Error("no_audio_context");
    const osc = ctx.createOscillator();
    osc.frequency.value = 440;
    const gain = ctx.createGain();
    gain.gain.value = 0.25;
    const dest = ctx.createMediaStreamDestination();
    // Pulse the tone so speaking detection sees changing levels but stays "loud".
    osc.connect(gain);
    gain.connect(dest);
    osc.start();
    this.fakeOsc = osc;
    return dest.stream;
  }

  async acquireMic() {
    if (wantFakeMic()) return this.makeFakeMicStream();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      const err = new Error("unsupported");
      err.name = "NotSupportedError";
      throw err;
    }
    return navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
  }

  async join({ roomCode, token, mySeat, seats, silentAuto = false }) {
    if (this.joined || this.joining) return true;
    if (!roomCode || !token || mySeat == null || mySeat < 0) return false;

    // Unlock pooled audio elements + AudioContext synchronously, before any await,
    // while the tap's user activation is still valid (iOS Safari).
    if (!silentAuto) this.unlockPlayback();
    else {
      this.ensurePool();
      this.ensureAudioContext();
      this.hookGestures();
    }

    this.joining = true;
    this.roomCode = roomCode;
    this.token = token;
    this.mySeat = mySeat;
    this.lastSeats = seats || [];
    this.onStateChange();

    try {
      const stream = await this.acquireMic();
      this.localStream = stream;
      this.muted = false;
      this.needsRejoinTap = false;

      await this.fetchIceServers(roomCode, token);

      this.joined = true;
      this.joining = false;
      this.resumeContexts();
      this.startSpeakingMeter();

      this.sendMsg({ type: "voice_state", joined: true, muted: this.muted });
      this.syncPeers(this.lastSeats, this.mySeat);
      // Tracks may arrive later; retry any element that is waiting.
      this.retryPlayback(false);
      this.onStateChange();
      return true;
    } catch (err) {
      this.joining = false;
      if (silentAuto) {
        this.needsRejoinTap = true;
        this.onStateChange();
        return false;
      }
      const name = err && err.name ? err.name : "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        this.onError("voice_permission_denied");
      } else if (name === "NotSupportedError") {
        this.onError("voice_unsupported");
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
    this.playbackBlocked = false;

    this.stopSpeakingMeter();

    if (this.localSpeaking && this.mySeat >= 0) {
      this.localSpeaking = false;
      this.onSpeakingChange(this.mySeat, false);
    }

    for (const seat of Array.from(this.peers.keys())) this.closePeer(seat);
    this.peers.clear();

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        try { track.stop(); } catch {}
      }
      this.localStream = null;
    }
    if (this.fakeOsc) {
      try { this.fakeOsc.stop(); } catch {}
      this.fakeOsc = null;
    }
    if (wasJoined && notifyServer) {
      this.sendMsg({ type: "voice_state", joined: false, muted: false });
    }
    this.onStateChange();
  }

  toggleMute() {
    if (!this.joined || !this.localStream) return;
    this.muted = !this.muted;
    for (const track of this.localStream.getAudioTracks()) track.enabled = !this.muted && !this.hostSilencedMe;
    if (this.muted && this.localSpeaking && this.mySeat >= 0) {
      this.localSpeaking = false;
      this.onSpeakingChange(this.mySeat, false);
    }
    this.sendMsg({ type: "voice_state", joined: true, muted: this.muted });
    this.retryPlayback(false);
    this.onStateChange();
  }

  toggleSpeaker() {
    this.speakerOn = !this.speakerOn;
    for (const entry of this.peers.values()) this.applySpeakerState(entry);
    if (this.speakerOn) this.retryPlayback(true);
    this.onStateChange();
  }

  applySpeakerState(entry) {
    const audible = this.speakerOn;
    if (entry.audioEl) {
      entry.audioEl.muted = !audible;
      entry.audioEl.volume = 1;
    }
    if (entry.webGain) {
      try { entry.webGain.gain.value = audible ? 1 : 0; } catch {}
    }
  }

  /** Retry play() on all remote elements. fromGesture=true when called from a tap. */
  retryPlayback(fromGesture = false) {
    this.resumeContexts();
    let anyBlocked = false;
    for (const entry of this.peers.values()) {
      if (!entry.remoteTrack) continue;
      const el = entry.audioEl;
      if (!this.speakerOn) continue;
      if (entry.webAudioActive) {
        if (this.audioCtx && this.audioCtx.state === "running") continue;
      }
      if (el && el.srcObject && !el.paused) {
        entry.playFailed = false;
        continue;
      }
      if (el) {
        try {
          el.muted = !this.speakerOn;
          const p = el.play();
          if (p && p.then) {
            p.then(() => {
              entry.playFailed = false;
              this.refreshPlaybackBlocked();
            }).catch(() => {
              entry.playFailed = true;
              if (fromGesture || this.ios) this.startWebAudioFallback(entry);
              this.refreshPlaybackBlocked();
            });
          }
        } catch {
          entry.playFailed = true;
        }
      }
      if (el && el.paused) anyBlocked = true;
    }
    if (fromGesture) {
      // Give play() promises a moment, then fall back for anything still paused.
      setTimeout(() => {
        for (const entry of this.peers.values()) {
          if (entry.remoteTrack && entry.audioEl && entry.audioEl.paused && this.speakerOn) {
            this.startWebAudioFallback(entry);
          }
        }
        this.refreshPlaybackBlocked();
      }, 350);
    }
    this.refreshPlaybackBlocked();
    return !anyBlocked;
  }

  refreshPlaybackBlocked() {
    let blocked = false;
    for (const entry of this.peers.values()) {
      if (!entry.remoteTrack || !this.speakerOn) continue;
      const elPlaying = entry.audioEl && entry.audioEl.srcObject && !entry.audioEl.paused;
      const webPlaying = entry.webAudioActive && this.audioCtx && this.audioCtx.state === "running";
      if (!elPlaying && !webPlaying) blocked = true;
    }
    if (blocked !== this.playbackBlocked) {
      this.playbackBlocked = blocked;
      this.onStateChange();
    }
  }

  startWebAudioFallback(entry) {
    if (entry.webAudioActive || !entry.remoteTrack) return;
    try {
      const ctx = this.ensureAudioContext();
      if (!ctx) return;
      // Use a CLONED track so the element keeps its own track untouched.
      const clone = entry.remoteTrack.clone();
      const src = ctx.createMediaStreamSource(new MediaStream([clone]));
      const gain = ctx.createGain();
      gain.gain.value = this.speakerOn ? 1 : 0;
      src.connect(gain);
      gain.connect(ctx.destination);
      entry.webSrc = src;
      entry.webGain = gain;
      entry.webClone = clone;
      entry.webAudioActive = true;
    } catch {
      entry.webAudioActive = false;
    }
  }

  stopWebAudioFallback(entry) {
    try { if (entry.webSrc) entry.webSrc.disconnect(); } catch {}
    try { if (entry.webGain) entry.webGain.disconnect(); } catch {}
    try { if (entry.webClone) entry.webClone.stop(); } catch {}
    entry.webSrc = null;
    entry.webGain = null;
    entry.webClone = null;
    entry.webAudioActive = false;
  }

  syncPeers(seats, mySeat) {
    this.lastSeats = seats || [];
    const seatChanged = this.mySeat !== -1 && mySeat !== this.mySeat;
    this.mySeat = mySeat;
    if (!this.joined) return;

    if (seatChanged) {
      // Our own voice id changed (e.g. player <-> spectator): the deterministic
      // offerer rule changes, so rebuild. Also drop peers whose id is now ours.
      for (const seat of Array.from(this.peers.keys())) this.closePeer(seat);
    }

    const activeVoiceSeats = new Set();
    for (const s of this.lastSeats) {
      const id = s.voiceId != null ? s.voiceId : s.seat;
      if (id === mySeat) continue;
      const human = s.spectator ? true : s.type === "human";
      if (human && s.connected && s.voiceJoined) activeVoiceSeats.add(id);
    }
    this.silencedPeers = new Set(
      this.lastSeats.filter((s) => s.spectator && s.silenced).map((s) => s.voiceId)
    );

    for (const seat of Array.from(this.peers.keys())) {
      if (!activeVoiceSeats.has(seat)) this.closePeer(seat);
    }

    for (const peerSeat of activeVoiceSeats) {
      if (!this.peers.has(peerSeat)) this.createPeer(peerSeat, mySeat < peerSeat);
    }
    this.applySilencedPeers();
  }

  /** Host-muted / talk-disabled spectators: drop their incoming audio locally. */
  applySilencedPeers() {
    for (const [id, entry] of this.peers.entries()) {
      const silenced = !!(this.silencedPeers && this.silencedPeers.has(id));
      entry.silencedByHost = silenced;
      if (entry.remoteTrack) {
        try { entry.remoteTrack.enabled = !silenced; } catch {}
      }
      if (entry.webGain && silenced) {
        try { entry.webGain.gain.value = 0; } catch {}
      }
    }
  }

  setHostSilencedMe(silenced) {
    this.hostSilencedMe = !!silenced;
    if (this.localStream) {
      for (const t of this.localStream.getAudioTracks()) t.enabled = !this.muted && !this.hostSilencedMe;
    }
  }

  createPeer(peerSeat, isOfferer) {
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const entry = {
      pc,
      isOfferer,
      audioEl: null,
      poolSlot: null,
      remoteStream: null,
      remoteTrack: null,
      pendingIce: [],
      speaking: false,
      lastLoudAt: 0,
      level: 0,
      restarted: false,
      playFailed: false,
      ontrackFired: false,
      webAudioActive: false,
      makingOffer: false,
    };
    this.peers.set(peerSeat, entry);

    // Reserve an unlocked pooled element up front.
    this.ensurePool();
    const slot = this.pool.find((s) => !s.inUse) || null;
    if (slot) {
      slot.inUse = true;
      entry.poolSlot = slot;
      entry.audioEl = slot.el;
    } else {
      entry.audioEl = this.makeAudioElement();
    }
    entry.audioEl.dataset.peerSeat = String(peerSeat);

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        if (this.hostSilencedMe) track.enabled = false;
        pc.addTrack(track, this.localStream);
      }
    }
    // Make sure we both send and receive audio even if the platform created a recv/send-only transceiver.
    this.ensureSendRecv(pc);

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
      if (ev.track && ev.track.kind && ev.track.kind !== "audio") return;
      entry.ontrackFired = true;
      // Safari may deliver an empty streams list; build one from the track.
      const stream =
        ev.streams && ev.streams[0] && ev.streams[0].getAudioTracks().length > 0
          ? ev.streams[0]
          : new MediaStream([ev.track]);
      entry.remoteStream = stream;
      entry.remoteTrack = ev.track;
      if (this.silencedPeers && this.silencedPeers.has(peerSeat)) {
        try { ev.track.enabled = false; } catch {}
      }
      try {
        ev.track.onunmute = () => this.playRemote(entry);
      } catch {}
      this.attachRemoteAudio(entry, stream);
      this.onStateChange();
    };

    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      if (st === "connected") this.playRemote(entry);
      if ((st === "failed" || st === "disconnected") && !entry.restarted && this.joined) {
        entry.restarted = true;
        if (this.mySeat < peerSeat) this.sendOffer(peerSeat, entry, { iceRestart: true });
      }
      this.onStateChange();
    };

    if (isOfferer) this.sendOffer(peerSeat, entry);
    return entry;
  }

  ensureSendRecv(pc) {
    try {
      for (const t of pc.getTransceivers()) {
        const kind = (t.receiver && t.receiver.track && t.receiver.track.kind) ||
          (t.sender && t.sender.track && t.sender.track.kind) || "audio";
        if (kind !== "audio") continue;
        if (t.direction !== "sendrecv" && t.direction !== "stopped") {
          try { t.direction = "sendrecv"; } catch {}
        }
      }
    } catch {}
  }

  async sendOffer(peerSeat, entry, opts = {}) {
    try {
      this.ensureSendRecv(entry.pc);
      const offer = await entry.pc.createOffer(opts);
      await entry.pc.setLocalDescription(offer);
      this.sendMsg({
        type: "voice_signal",
        toSeat: peerSeat,
        signalType: "offer",
        payload: { type: offer.type, sdp: offer.sdp },
      });
    } catch {}
  }

  async handleSignal({ fromSeat, signalType, payload }) {
    if (!this.joined || fromSeat === this.mySeat) return;
    let entry = this.peers.get(fromSeat);
    if (!entry) entry = this.createPeer(fromSeat, false);
    const pc = entry.pc;

    try {
      if (signalType === "offer" && payload) {
        // Glare: if we are the designated offerer and already offered, ignore a colliding offer
        // from the higher seat (it will answer ours).
        if (pc.signalingState === "have-local-offer" && this.mySeat < fromSeat) return;
        if (pc.signalingState === "have-local-offer") {
          try { await pc.setLocalDescription({ type: "rollback" }); } catch {}
        }
        await pc.setRemoteDescription(new RTCSessionDescription(payload));
        // Local mic must be on a sendrecv transceiver before answering.
        if (this.localStream) {
          const hasSender = pc.getSenders().some((s) => s.track && s.track.kind === "audio");
          if (!hasSender) {
            for (const track of this.localStream.getAudioTracks()) pc.addTrack(track, this.localStream);
          }
        }
        this.ensureSendRecv(pc);
        await this.flushPendingIce(entry);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.ensureSendRecv(pc);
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
    } catch {}
  }

  async flushPendingIce(entry) {
    while (entry.pendingIce.length > 0) {
      const cand = entry.pendingIce.shift();
      try { await entry.pc.addIceCandidate(new RTCIceCandidate(cand)); } catch {}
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
    try {
      entry.pc.ontrack = null;
      entry.pc.onicecandidate = null;
      entry.pc.onconnectionstatechange = null;
      entry.pc.close();
    } catch {}
    this.stopWebAudioFallback(entry);
    if (entry.audioEl) {
      try {
        entry.audioEl.pause();
        entry.audioEl.srcObject = null;
      } catch {}
      if (entry.poolSlot) {
        entry.poolSlot.inUse = false;
      } else {
        try { entry.audioEl.remove(); } catch {}
      }
    }
    this.refreshPlaybackBlocked();
  }

  attachRemoteAudio(entry, stream) {
    const el = entry.audioEl || this.makeAudioElement();
    entry.audioEl = el;
    if (!el.isConnected) this.ensureAudioContainer().appendChild(el);
    try { el.removeAttribute("src"); } catch {}
    el.srcObject = stream;
    el.muted = !this.speakerOn;
    el.volume = 1;
    this.playRemote(entry);
  }

  playRemote(entry) {
    const el = entry.audioEl;
    if (!el || !entry.remoteStream) return;
    if (el.srcObject !== entry.remoteStream) el.srcObject = entry.remoteStream;
    el.muted = !this.speakerOn;
    let p;
    try { p = el.play(); } catch { p = null; entry.playFailed = true; }
    if (p && p.then) {
      p.then(() => {
        entry.playFailed = false;
        this.refreshPlaybackBlocked();
      }).catch(() => {
        entry.playFailed = true;
        this.playbackBlocked = true;
        this.onStateChange();
        // Try Web Audio route (context was unlocked during Join Voice on most browsers).
        this.startWebAudioFallback(entry);
        setTimeout(() => this.refreshPlaybackBlocked(), 400);
      });
    }
    // Detect silent failure: still paused shortly after.
    setTimeout(() => {
      if (!this.joined || !entry.remoteTrack) return;
      if (el.paused && this.speakerOn) {
        entry.playFailed = true;
        this.startWebAudioFallback(entry);
      }
      this.refreshPlaybackBlocked();
    }, 1200);
  }

  startSpeakingMeter() {
    if (this.meterTimer) return;
    this.meterTimer = setInterval(() => this.pollLevels(), 200);
  }

  stopSpeakingMeter() {
    if (this.meterTimer) {
      clearInterval(this.meterTimer);
      this.meterTimer = null;
    }
  }

  async pollLevels() {
    if (this.statsBusy || !this.joined) return;
    this.statsBusy = true;
    const now = Date.now();
    const HOLD_MS = 400;
    try {
      for (const [seat, entry] of this.peers.entries()) {
        let level = 0;
        try {
          const receiver = entry.pc.getReceivers().find((r) => r.track && r.track.kind === "audio");
          if (receiver && receiver.getSynchronizationSources) {
            for (const s of receiver.getSynchronizationSources()) {
              if (typeof s.audioLevel === "number") level = Math.max(level, s.audioLevel);
            }
          }
          if (level === 0) {
            const stats = await entry.pc.getStats();
            stats.forEach((r) => {
              if (r.type === "inbound-rtp" && (r.kind === "audio" || r.mediaType === "audio")) {
                if (typeof r.audioLevel === "number") level = Math.max(level, r.audioLevel);
              }
            });
          }
        } catch {}
        entry.level = level;
        if (level > 0.01) entry.lastLoudAt = now;
        const speaking = now - entry.lastLoudAt < HOLD_MS;
        if (speaking !== entry.speaking) {
          entry.speaking = speaking;
          this.onSpeakingChange(seat, speaking);
        }
        // Keep playback alive if the element got paused by the OS.
        if (this.speakerOn && entry.remoteTrack && entry.audioEl && entry.audioEl.paused && !entry.webAudioActive) {
          this.playRemote(entry);
        }
      }

      // Local mic level from outbound/media-source stats (no MediaStreamSource on iOS remote streams).
      let localLevel = 0;
      if (!this.muted) {
        for (const entry of this.peers.values()) {
          try {
            const stats = await entry.pc.getStats();
            stats.forEach((r) => {
              if (r.type === "media-source" && (r.kind === "audio" || r.mediaType === "audio")) {
                if (typeof r.audioLevel === "number") localLevel = Math.max(localLevel, r.audioLevel);
              }
            });
          } catch {}
          if (localLevel > 0) break;
        }
      }
      if (localLevel > 0.01) this.localLastLoudAt = now;
      const localSpeaking = !this.muted && now - this.localLastLoudAt < HOLD_MS;
      if (localSpeaking !== this.localSpeaking) {
        this.localSpeaking = localSpeaking;
        if (this.mySeat >= 0) this.onSpeakingChange(this.mySeat, localSpeaking);
      }
    } finally {
      this.statsBusy = false;
    }
  }

  getDebugStats() {
    const peerStates = {};
    const remoteTrackSeats = [];
    const speakingSeats = [];
    if (this.localSpeaking && this.mySeat >= 0) speakingSeats.push(this.mySeat);
    for (const [seat, entry] of this.peers.entries()) {
      peerStates[seat] = entry.pc.connectionState;
      if (entry.remoteStream && entry.remoteStream.getAudioTracks().length > 0) remoteTrackSeats.push(seat);
      if (entry.speaking) speakingSeats.push(seat);
    }
    return {
      joined: this.joined,
      muted: this.muted,
      speakerOn: this.speakerOn,
      hasTurn: this.hasTurn,
      needsRejoinTap: this.needsRejoinTap,
      playbackBlocked: this.playbackBlocked,
      peerStates,
      remoteTrackSeats,
      speakingSeats,
    };
  }

  async getDiagnostics() {
    const lines = [];
    lines.push("UA: " + (navigator.userAgent || "").slice(0, 120));
    lines.push(
      "iOS=" + this.ios +
      " joined=" + this.joined +
      " muted=" + this.muted +
      " speaker=" + this.speakerOn +
      " turn=" + this.hasTurn +
      " blocked=" + this.playbackBlocked +
      " unlocked=" + this.unlocked
    );
    lines.push("voiceCtx=" + (this.audioCtx ? this.audioCtx.state : "none") + " mySeat=" + this.mySeat);
    if (this.localStream) {
      lines.push(
        "mic: " +
          this.localStream.getAudioTracks().map((t) => t.readyState + (t.enabled ? "" : "/disabled") + (t.muted ? "/muted" : "")).join(",")
      );
    }
    for (const [seat, entry] of this.peers.entries()) {
      const pc = entry.pc;
      lines.push("--- peer seat " + seat + (entry.isOfferer ? " (we offer)" : " (we answer)") + " ---");
      lines.push("conn=" + pc.connectionState + " ice=" + pc.iceConnectionState + " sig=" + pc.signalingState);
      try {
        const dirs = pc.getTransceivers().map((t) => (t.direction || "?") + "/" + (t.currentDirection || "-"));
        lines.push("transceivers: " + dirs.join(", "));
      } catch {}
      const tr = entry.remoteTrack;
      lines.push(
        "ontrack=" + entry.ontrackFired +
        (tr ? " track=" + tr.readyState + (tr.muted ? "/muted" : "/unmuted") + (tr.enabled ? "" : "/disabled") : " track=none")
      );
      const el = entry.audioEl;
      if (el) {
        lines.push(
          "audioEl paused=" + el.paused + " muted=" + el.muted + " vol=" + el.volume +
          " ready=" + el.readyState + " srcObject=" + !!el.srcObject + " inDom=" + el.isConnected
        );
      }
      lines.push("webAudioFallback=" + !!entry.webAudioActive + " level=" + (entry.level || 0).toFixed(3));
      try {
        const stats = await pc.getStats();
        let pair = null;
        const byId = new Map();
        stats.forEach((r) => byId.set(r.id, r));
        let inbound = null;
        let outbound = null;
        stats.forEach((r) => {
          if (r.type === "inbound-rtp" && (r.kind === "audio" || r.mediaType === "audio")) inbound = r;
          if (r.type === "outbound-rtp" && (r.kind === "audio" || r.mediaType === "audio")) outbound = r;
          if (r.type === "transport" && r.selectedCandidatePairId) pair = byId.get(r.selectedCandidatePairId) || pair;
          if (r.type === "candidate-pair" && (r.selected || (r.nominated && r.state === "succeeded"))) pair = pair || r;
        });
        if (pair) {
          const l = byId.get(pair.localCandidateId);
          const rr = byId.get(pair.remoteCandidateId);
          lines.push(
            "pair: local=" + (l ? l.candidateType + "/" + l.protocol : "?") +
            " remote=" + (rr ? rr.candidateType + "/" + rr.protocol : "?")
          );
        } else {
          lines.push("pair: none");
        }
        lines.push(
          "inbound bytes=" + (inbound ? inbound.bytesReceived : "-") +
          " audioLevel=" + (inbound && inbound.audioLevel != null ? Number(inbound.audioLevel).toFixed(3) : "-") +
          " packets=" + (inbound ? inbound.packetsReceived : "-")
        );
        lines.push("outbound bytes=" + (outbound ? outbound.bytesSent : "-") + " packets=" + (outbound ? outbound.packetsSent : "-"));
      } catch (e) {
        lines.push("stats error: " + (e && e.message));
      }
    }
    return lines.join("\n");
  }
}
