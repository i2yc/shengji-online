// Multiplayer client for Sheng Ji Online (升级联机版).
// Connects to Cloudflare Worker + SQLite Durable Object via WebSocket Hibernation API.

import {
  LEVELS,
  SUIT_SYMBOL,
  SUIT_COLOR,
  cardPoints,
  isTrump,
  sortHand,
  formatCardShort,
  buildLegalFollow,
} from "../engine/index.js";
import { STRINGS } from "../i18n/strings.js";
import { canonicalRoomCode, parseRoomName } from "../roomNames.js?v=20261231-name1";
import {
  unlockAudio,
  playCardSound,
  playPointsSound,
  playFanfare,
} from "./sound.js";
import { renderQrSvg } from "./qrcode.js";
import { VoiceManager, isWeChatBrowser } from "./voice.js";

const API_BASE = window.__SHENGJI_API_BASE__ || "https://shengji-online-api.judybuildsapps.workers.dev";
const WS_BASE = API_BASE.replace(/^http/, "ws");
const APP_URL = "https://i2yc.github.io/shengji-online/";

const STORAGE_NICK = "shengji_online_nick";
const STORAGE_LANG = "shengji_online_lang";
const STORAGE_SOUND = "shengji_online_sound";
const STORAGE_TOKENS = "shengji_online_tokens_v1";
const STORAGE_LAST_ROOM = "shengji_online_last_room_v1";
const ROOM_CODE_RE = { test: (value) => parseRoomName(value || "").ok };
const memoryStorage = new Map();

function storeGet(key) {
  try {
    const value = localStorage.getItem(key);
    if (value !== null) return value;
  } catch {}
  try {
    const value = sessionStorage.getItem(key);
    if (value !== null) return value;
  } catch {}
  return memoryStorage.has(key) ? memoryStorage.get(key) : null;
}

function storeSet(key, value) {
  memoryStorage.set(key, value);
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {}
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch {}
}

let selectedCreateMode = 4;
const speakingSeats = new Set();

function voicePrefKey(code) {
  return `shengji_voice_wanted_${String(code || "") ? canonicalRoomCode(code) : ""}`;
}
function getVoiceWanted(code) {
  try { return sessionStorage.getItem(voicePrefKey(code)) === "1"; } catch { return false; }
}
function setVoiceWanted(code, wanted) {
  if (!code) return;
  try {
    if (wanted) sessionStorage.setItem(voicePrefKey(code), "1");
    else sessionStorage.removeItem(voicePrefKey(code));
  } catch {}
}

function isSpectatorView() {
  return !!(roomState && roomState.isSpectator);
}

function voiceMembers() {
  if (!roomState) return [];
  const players = roomState.seats.map((s) => ({ ...s, voiceId: s.seat, spectator: false }));
  const specs = (roomState.spectators || []).map((s) => ({ ...s, spectator: true, type: "human" }));
  return [...players, ...specs];
}

function myVoiceId() {
  if (!roomState) return -1;
  return roomState.isSpectator ? roomState.myVoiceId : roomState.mySeat;
}

let spectatorViewSeat = 0;

function viewAnchorSeat() {
  if (!roomState) return 0;
  if (roomState.isSpectator) return ((spectatorViewSeat % roomState.seats.length) + roomState.seats.length) % roomState.seats.length;
  return roomState.mySeat;
}

function applySpeakingIndicator(seat, isSpeaking) {
  if (isSpeaking) speakingSeats.add(seat);
  else speakingSeats.delete(seat);

  // Update lobby seat card
  const lobbyCard = document.querySelector(`#seatsGrid .seat-card[data-seat="${seat}"]`);
  if (lobbyCard) lobbyCard.classList.toggle("voice-speaking", isSpeaking);
  document.querySelectorAll(`[data-spec-voice="${seat}"]`).forEach((n) => n.classList.toggle("voice-speaking", isSpeaking));

  // Update table visual seat & southInfo
  if (roomState && roomState.seats) {
    const n = roomState.seats.length;
    const vIdx = seat >= 100 ? -1 : (seat - viewAnchorSeat() + n) % n;
    const seatEl = el(`vseat${vIdx}`);
    if (seatEl) seatEl.classList.toggle("voice-speaking", isSpeaking);
    if (vIdx === 0) {
      const si = el("southInfo");
      if (si) si.classList.toggle("voice-speaking", isSpeaking);
    }
  }
}

const voice = new VoiceManager({
  apiBase: API_BASE,
  sendMsg: (payload) => sendMsg(payload),
  onStateChange: () => renderVoiceBar(),
  onSpeakingChange: (seat, speaking) => applySpeakingIndicator(seat, speaking),
  onError: (errKey) => showGameError(errKey),
});
window.__shengjiVoice = voice;

function renderVoiceBar() {
  const bar = el("voiceBar");
  if (!bar) return;
  const inRoom = !!roomState;
  bar.classList.toggle("hidden", !inRoom);
  if (!inRoom) return;

  const joinBtn = el("btnVoiceJoin");
  const rejoinBtn = el("btnVoiceRejoin");
  const controls = el("voiceControls");
  const muteBtn = el("btnVoiceMute");
  const spkBtn = el("btnVoiceSpeaker");
  const leaveBtn = el("btnVoiceLeave");
  const countEl = el("voicePeerCount");
  const wechatEl = el("wechatVoiceHint");
  const enableBtn = el("btnVoiceEnableSound");
  if (enableBtn) {
    enableBtn.classList.toggle("hidden", !(voice.joined && voice.playbackBlocked && voice.speakerOn));
    enableBtn.textContent = S().voiceEnableSound;
  }

  const inVoiceCount = voiceMembers().filter((s) => (s.spectator || s.type === "human") && s.connected && s.voiceJoined).length;

  joinBtn.classList.toggle("hidden", voice.joined || voice.needsRejoinTap);
  joinBtn.disabled = voice.joining;
  joinBtn.textContent = voice.joining ? S().voiceJoining : S().voiceJoin;

  rejoinBtn.classList.toggle("hidden", voice.joined || !voice.needsRejoinTap);
  rejoinBtn.textContent = S().voiceRejoin;

  controls.classList.toggle("hidden", !voice.joined);
  muteBtn.textContent = voice.muted ? S().voiceMicMuted : S().voiceMicOn;
  muteBtn.classList.toggle("is-muted", voice.muted);
  spkBtn.textContent = voice.speakerOn ? S().voiceSpkOn : S().voiceSpkOff;
  spkBtn.classList.toggle("is-off", !voice.speakerOn);
  leaveBtn.textContent = S().voiceLeave;

  countEl.classList.toggle("hidden", inVoiceCount === 0);
  if (inVoiceCount > 0) countEl.textContent = S().voiceInCall(inVoiceCount);

  wechatEl.classList.toggle("hidden", !isWeChatBrowser());
  wechatEl.textContent = S().wechatHint;
}

function voiceBadgeHtml(s) {
  if (!s || s.type !== "human" || !s.voiceJoined) return "";
  return s.voiceMuted
    ? `<span class="voice-badge muted" title="Muted">🔇</span>`
    : `<span class="voice-badge" title="In Voice">🎙</span>`;
}
let lang = storeGet(STORAGE_LANG) || "zh";
let soundEnabled = storeGet(STORAGE_SOUND) !== "false";

let roomCode = null;
let playerToken = null;
let roomState = null;
let ws = null;
let connStatus = "disconnected"; // connected | reconnecting | disconnected
let reconnectTimer = null;
let reconnectDelay = 800;
let pingInterval = null;
let countdownInterval = null;
let lastHandledEventSeq = 0;
let selectedIds = new Set();
let errorTimer = null;
let declToastTimer = null;
let summaryShownForRound = 0;

const el = (id) => document.getElementById(id);
const S = () => STRINGS[lang];

function roomTokenKey(code) {
  return "shengji_online_token_" + canonicalRoomCode(code);
}

// Keep canonical keys compatible with tokens saved by existing rooms.
function rememberRoomName(code, display) {
  if (!code || !display) return;
  const key = "shengji_online_room_name_" + canonicalRoomCode(code);
  if (storeGet(key) !== display) storeSet(key, display);
}

function storedRoomName(code) {
  if (!code) return code;
  return storeGet("shengji_online_room_name_" + canonicalRoomCode(code)) || code;
}

function roomDisplayName(state = roomState) {
  return state ? (state.roomName || state.code) : "";
}

function escapeRoomName(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function roomApiUrl(code, action) {
  return API_BASE + "/api/rooms/" + encodeURIComponent(canonicalRoomCode(code)) + "/" + action;
}

function loadTokens() {
  try {
    const map = JSON.parse(storeGet(STORAGE_TOKENS) || "{}");
    return map && typeof map === "object" && !Array.isArray(map) ? map : {};
  } catch {
    return {};
  }
}

function saveRoomToken(code, token) {
  code = canonicalRoomCode(code);
  const map = loadTokens();
  map[code] = token;
  storeSet(STORAGE_TOKENS, JSON.stringify(map));
  storeSet(roomTokenKey(code), token);
  storeSet(STORAGE_LAST_ROOM, code);
}

function getRoomToken(code) {
  if (!code) return null;
  code = canonicalRoomCode(code);
  return storeGet(roomTokenKey(code)) || loadTokens()[code] || null;
}

function clearRoomToken(code) {
  code = canonicalRoomCode(code);
  const map = loadTokens();
  delete map[code];
  storeSet("shengji_online_room_name_" + code, null);
  storeSet(STORAGE_TOKENS, JSON.stringify(map));
  storeSet(roomTokenKey(code), null);
  if (storeGet(STORAGE_LAST_ROOM) === code) storeSet(STORAGE_LAST_ROOM, null);
}

function lastSavedRoom() {
  const last = storeGet(STORAGE_LAST_ROOM);
  if (ROOM_CODE_RE.test(last || "") && getRoomToken(last)) return last;
  // Migrate sessions saved before the home screen remembered the last room.
  const previous = Object.keys(loadTokens()).filter((c) => ROOM_CODE_RE.test(c) && getRoomToken(c));
  return previous.length ? previous[previous.length - 1] : null;
}

function updateRoomUrl(code) {
  const url = new URL(window.location.href);
  if (code) url.searchParams.set("room", storedRoomName(code));
  else url.searchParams.delete("room");
  if (url.toString() !== window.location.href) window.history.replaceState({}, "", url.toString());
}

function inviteUrl(code) {
  return `${APP_URL}?room=${encodeURIComponent(code)}`;
}

function cardColorClass(card) {
  if (card.suit === "JOKER") return card.rank === "BJ" ? "joker-bj" : "joker-sj";
  return SUIT_COLOR[card.suit] === "red" ? "red" : "black";
}

function renderMiniCard(card, levelRank, trumpSuit) {
  const div = document.createElement("div");
  const trump = levelRank ? isTrump(card, levelRank, trumpSuit) : false;
  div.className = `mini-card ${cardColorClass(card)}${trump ? " is-trump" : ""}`;
  const rText =
    card.rank === "BJ"
      ? lang === "zh" ? "大" : "BJ"
      : card.rank === "SJ"
        ? lang === "zh" ? "小" : "SJ"
        : card.rank;
  const sText = card.suit === "JOKER" ? (lang === "zh" ? "王" : "★") : SUIT_SYMBOL[card.suit];
  div.innerHTML = `<span class="mc-rank">${rText}</span><span class="mc-suit">${sText}</span>`;
  return div;
}

function renderHandCard(card, levelRank, trumpSuit, isSelected) {
  const btn = document.createElement("button");
  btn.type = "button";
  const trump = isTrump(card, levelRank, trumpSuit);
  const pts = cardPoints(card);
  btn.className = `pcard ${cardColorClass(card)}${trump ? " is-trump" : ""}${pts > 0 ? " is-point" : ""}${isSelected ? " selected" : ""}`;
  btn.dataset.cardId = card.id;
  btn.setAttribute("aria-pressed", isSelected ? "true" : "false");

  const rText =
    card.rank === "BJ"
      ? lang === "zh" ? "大" : "BJ"
      : card.rank === "SJ"
        ? lang === "zh" ? "小" : "SJ"
        : card.rank;
  const sText = card.suit === "JOKER" ? (lang === "zh" ? "王" : "★") : SUIT_SYMBOL[card.suit];
  const trumpTag = trump ? `<span class="pc-trump-tag">${lang === "zh" ? "主" : "T"}</span>` : "";

  btn.innerHTML = `
    <div class="pc-corner">
      <span class="pc-rank">${rText}</span>
      <span class="pc-suit">${sText}</span>
      ${trumpTag}
    </div>
    <span class="pc-big-suit">${sText}</span>
  `;
  btn.addEventListener("click", () => {
    unlockAudio();
    if (selectedIds.has(card.id)) selectedIds.delete(card.id);
    else selectedIds.add(card.id);
    renderGameTable();
  });
  return btn;
}

function showEntryError(msg) {
  const box = el("entryError");
  box.textContent = msg;
  box.classList.remove("hidden");
}

function clearEntryError() {
  el("entryError").classList.add("hidden");
  el("removedNotice")?.remove();
}

function showGameError(key) {
  const msg = S().errors[key] || key;
  if (roomState?.status === "lobby") {
    const lobbyError = el("lobbyError");
    lobbyError.textContent = msg;
    lobbyError.classList.remove("hidden");
    setTimeout(() => lobbyError.classList.add("hidden"), 3000);
    return;
  }
  const toast = el("errorToast");
  if (!toast) return;
  toast.textContent = msg;
  toast.classList.remove("hidden");
  clearTimeout(errorTimer);
  errorTimer = setTimeout(() => toast.classList.add("hidden"), 2600);
}

function showDeclToast(text) {
  const toast = el("declarationToast");
  if (!toast) return;
  toast.textContent = text;
  toast.classList.remove("hidden");
  clearTimeout(declToastTimer);
  declToastTimer = setTimeout(() => toast.classList.add("hidden"), 2400);
}

function spawnPointCelebration(points) {
  const layer = el("celebrationLayer");
  if (!layer) return;
  const pop = document.createElement("div");
  pop.className = "score-pop";
  pop.textContent = `+${points}${lang === "zh" ? " 分 ✨" : " pts ✨"}`;
  layer.appendChild(pop);
  setTimeout(() => pop.remove(), 1700);
}

// ---------------------------------------------------------------------------
// API & WebSocket Connection
// ---------------------------------------------------------------------------

async function createRoom() {
  unlockAudio();
  clearEntryError();
  const name = el("nicknameInput").value.trim() || "Judy";
  const customName = el("customRoomNameInput").value.trim().normalize("NFC");
  if (customName && !parseRoomName(customName).ok) {
    showEntryError(S().errors.invalid_room_name);
    el("customRoomNameInput").focus();
    return;
  }
  storeSet(STORAGE_NICK, name);
  el("btnCreateRoom").disabled = true;
  try {
    const resp = await fetch(`${API_BASE}/api/rooms`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, numPlayers: selectedCreateMode, ...(customName ? { roomName: customName } : {}) }),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      showEntryError(S().errors[data.error] || data.error || S().errors.network);
      return;
    }
    rememberRoomName(data.code, data.roomName || data.code);
    enterRoom(data.code, data.token);
  } catch {
    showEntryError(S().errors.network);
  } finally {
    el("btnCreateRoom").disabled = false;
  }
}

async function joinRoomByCode(rawCode, existingToken = null, asSpectator = false) {
  unlockAudio();
  clearEntryError();
  const code = canonicalRoomCode(rawCode || "");
  if (!ROOM_CODE_RE.test(code)) {
    showEntryError(S().errors.invalid_room_code);
    return;
  }
  const name = el("nicknameInput").value.trim() || storeGet(STORAGE_NICK) || "";
  if (name) storeSet(STORAGE_NICK, name);
  el("btnJoinRoom").disabled = true;
  el("btnReturnRoom").disabled = true;
  try {
    const tokenToTry = existingToken || getRoomToken(code);
    let data;
    // The server may need a moment to notice that the previous page closed.
    for (let attempt = 0; attempt < 4; attempt++) {
      const resp = await fetch(roomApiUrl(code, "join"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name || undefined, token: tokenToTry || undefined, asSpectator: asSpectator || undefined }),
      });
      data = await resp.json();
      if (resp.ok && data.ok) {
        enterRoom(code, data.token);
        return;
      }
      if (data.error === "nickname_online" && attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, 700));
        continue;
      }
      break;
    }
    if (data?.error === "removed_by_host") {
      removedFromRoom(code);
      return;
    }
    if (data?.error === "room_not_found") clearRoomToken(code);
    showEntryError(S().errors[data?.error] || data?.error || S().errors.network);
    renderAll();
  } catch {
    showEntryError(S().errors.network);
  } finally {
    el("btnJoinRoom").disabled = false;
    el("btnReturnRoom").disabled = false;
  }
}

function disconnectSocket(reason = "leave") {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (pingInterval) clearInterval(pingInterval);
  pingInterval = null;
  const old = ws;
  ws = null;
  if (old) {
    old.onopen = null;
    old.onmessage = null;
    old.onclose = null;
    old.onerror = null;
    try {
      if (old.readyState === WebSocket.CONNECTING) {
        old.onopen = () => old.close(1000, reason);
      } else {
        old.close(1000, reason);
      }
    } catch {}
  }
}

function enterRoom(code, token) {
  code = canonicalRoomCode(code);
  if (roomCode !== code || playerToken !== token) {
    roomState = null;
    selectedIds.clear();
    lastHandledEventSeq = 0;
    summaryShownForRound = 0;
  }
  roomCode = code;
  playerToken = token;
  saveRoomToken(roomCode, playerToken);
  updateRoomUrl(roomCode);
  connectWs();
}

function showRemovedNotice() {
  let notice = el("removedNotice");
  if (!notice) {
    notice = document.createElement("div");
    notice.id = "removedNotice";
    notice.className = "error-inline";
    notice.setAttribute("role", "alert");
    el("entryView").insertBefore(notice, el("returnRoomCard"));
  }
  notice.textContent = lang === "zh" ? "你已被房主移出房间" : "You were removed by the host";
}

function removedFromRoom(code) {
  clearRoomToken(code);
  resetToHome();
  showRemovedNotice();
}

function resetToHome(keepUrlCode = null) {
  if (roomCode) setVoiceWanted(roomCode, false);
  voice.leave({ notifyServer: false });
  speakingSeats.clear();
  disconnectSocket();
  roomCode = null;
  playerToken = null;
  roomState = null;
  selectedIds.clear();
  lastHandledEventSeq = 0;
  summaryShownForRound = 0;
  connStatus = "disconnected";
  updateRoomUrl(keepUrlCode);
  if (keepUrlCode) el("roomCodeInput").value = storedRoomName(keepUrlCode);
  closeModal();
  renderAll();
}

function leaveRoom() {
  // Exiting only disconnects. Keep the seat and identity reserved for returning.
  resetToHome();
}

let lastPongAt = 0;

function scheduleReconnect() {
  if (pingInterval) clearInterval(pingInterval);
  pingInterval = null;
  if (!roomCode || reconnectTimer) return;
  connStatus = "reconnecting";
  renderConnectionIndicator();
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    reconnectDelay = Math.min(8000, Math.floor(reconnectDelay * 1.6));
    connectWs();
  }, reconnectDelay);
}

let checkingRoom = false;
async function checkUnavailableRoom() {
  if (checkingRoom || !roomCode) return;
  checkingRoom = true;
  const code = roomCode;
  const token = playerToken;
  try {
    const resp = await fetch(roomApiUrl(code, "session"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
    const data = await resp.json().catch(() => ({}));
    if (roomCode !== code || playerToken !== token) return;
    if (data.error === "removed_by_host") {
      removedFromRoom(code);
      return;
    }
    if (resp.status === 404) {
      clearRoomToken(code);
      resetToHome(code);
      showEntryError(S().errors.room_not_found);
    }
  } catch {
    // Temporary network failure; keep retrying with the same identity.
  } finally {
    checkingRoom = false;
  }
}

function connectWs() {
  if (!roomCode || !playerToken) return;
  disconnectSocket("reconnect");
  connStatus = "reconnecting";
  renderConnectionIndicator();

  const socket = new WebSocket(
    `${WS_BASE}/api/rooms/${encodeURIComponent(roomCode)}/ws?token=${encodeURIComponent(playerToken)}`
  );
  ws = socket;

  socket.onopen = () => {
    if (ws !== socket) return;
    connStatus = "connected";
    reconnectDelay = 800;
    lastPongAt = Date.now();
    renderConnectionIndicator();
    if (pingInterval) clearInterval(pingInterval);
    pingInterval = setInterval(() => {
      if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
      if (Date.now() - lastPongAt > 65000) {
        connectWs();
        return;
      }
      socket.send("ping");
    }, 25000);
  };

  socket.onmessage = (ev) => {
    if (ws !== socket) return;
    lastPongAt = Date.now();
    if (ev.data === "pong") return;
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.type === "kicked") {
      removedFromRoom(roomCode);
      return;
    }
    if (msg.type === "voice_signal") {
      voice.handleSignal(msg);
    } else if (msg.type === "voice_peer_left") {
      voice.handlePeerLeft(msg.seat);
    } else if (msg.type === "state") {
      rememberRoomName(msg.code, roomDisplayName(msg));
      updateRoomUrl(msg.code);
      handleStateUpdate(msg);
    } else if (msg.type === "error") {
      showGameError(msg.error);
    } else if (msg.type === "notice") {
      if (msg.key === "no_decl_yet") showDeclToast(S().noDeclYet);
    }
  };

  socket.onclose = (ev) => {
    if (ws !== socket) return;
    ws = null;
    if (ev.code === 4003 || ev.reason === "kicked") {
      removedFromRoom(roomCode);
      return;
    }
    if (ev.reason === "replaced") {
      // Another tab/browser took over this seat; don't make the two fight.
      resetToHome();
      return;
    }
    scheduleReconnect();
    checkUnavailableRoom();
  };

  socket.onerror = () => {
    if (ws !== socket) return;
    try { socket.close(); } catch {}
  };
}

function resumeConnection() {
  if (!roomCode || !playerToken) return;
  updateRoomUrl(roomCode);
  if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
    reconnectDelay = 800;
    connectWs();
  } else if (ws.readyState === WebSocket.OPEN) {
    ws.send("ping");
  }
}

function sendMsg(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function handleStateUpdate(nextState) {
  const prevPhase = roomState?.match?.phase;
  roomState = nextState;

  if (voice.joined) {
    // If server lost our voiceJoined flag after a brief WS reconnect, re-announce it
    const mySeatObj = voiceMembers().find((s) => s.voiceId === myVoiceId());
    if (mySeatObj && !mySeatObj.voiceJoined) {
      sendMsg({ type: "voice_state", joined: true, muted: voice.muted });
    }
    voice.setHostSilencedMe(!!roomState.hostMutedMe);
    voice.syncPeers(voiceMembers(), myVoiceId());
  } else if (!voice.joining && !voice.needsRejoinTap && roomCode && getVoiceWanted(roomCode)) {
    // Attempt automatic voice restore after page reload / reconnect
    voice.join({
      roomCode,
      token: playerToken,
      mySeat: myVoiceId(),
      seats: voiceMembers(),
      silentAuto: true,
    });
  }

  // Prune selected card IDs that are no longer in my hand
  const myHand = roomState.match?.hand?.myHand || [];
  const handIdSet = new Set(myHand.map((c) => c.id));
  for (const id of Array.from(selectedIds)) {
    if (!handIdSet.has(id)) selectedIds.delete(id);
  }

  // Handle new events for sounds & toasts
  const evt = roomState.lastEvent;
  if (evt && evt.seq > lastHandledEventSeq) {
    lastHandledEventSeq = evt.seq;
    if (evt.type === "declaration" && evt.declaration) {
      const d = evt.declaration;
      const suitText = S().suitNames[d.suit] || d.suit;
      const verb = d.overcall
        ? (lang === "zh" ? "反主" : "overcalled")
        : (lang === "zh" ? "亮主" : "declared");
      const dirList = roomState && roomState.seats.length === 6 ? S().seatDirs6 : S().seatDirs;
      showDeclToast(`${evt.name || dirList[d.seat]} ${verb} ${suitText}`);
      playCardSound(soundEnabled, evt.cards ? evt.cards.length : 1);
    } else if (evt.type === "play") {
      playCardSound(soundEnabled, evt.cards ? evt.cards.length : 1);
      if (evt.trickComplete && evt.completedTrick && evt.completedTrick.points > 0) {
        const myTeam = roomState.mySeat % 2;
        const winTeam = evt.completedTrick.winnerSeat % 2;
        if (winTeam === myTeam) {
          spawnPointCelebration(evt.completedTrick.points);
          playPointsSound(soundEnabled);
        }
      }
      if (evt.handComplete && evt.outcome) {
        const myTeam = roomState.mySeat % 2;
        if (evt.outcome.winningTeam === myTeam && soundEnabled) {
          playFanfare(soundEnabled, 0.45);
        }
      }
    }
  }

  // Auto-open Hand Summary modal once per completed round
  if (
    roomState.match &&
    (roomState.match.phase === "hand_summary" || roomState.match.phase === "match_over") &&
    roomState.match.roundNumber !== summaryShownForRound
  ) {
    summaryShownForRound = roomState.match.roundNumber;
    renderAll();
    openHandSummaryModal();
    return;
  }
  if (prevPhase && prevPhase !== roomState.match?.phase && roomState.match?.phase === "dealing") {
    closeModal();
  }

  renderAll();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderStaticTexts() {
  document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
  el("brandBadge").textContent = S().brand;
  el("btnLang").textContent = lang === "zh" ? "EN" : "中文";
  el("btnSound").textContent = soundEnabled ? "🔊" : "🔇";
  el("entryTitle").textContent = S().entryTitle;
  el("entrySub").textContent = S().entrySub;
  el("lblNickname").textContent = S().lblNickname;
  el("nicknameInput").placeholder = S().nickPlaceholder;
  el("lblEntryMode").textContent = S().lblMode;
  el("btnEntryMode4").textContent = S().mode4p;
  el("btnEntryMode6").textContent = S().mode6p;
  el("lblLobbyMode").textContent = S().lblMode;
  el("btnLobbyMode4").textContent = S().mode4p;
  el("btnLobbyMode6").textContent = S().mode6p;
  el("btnCreateRoom").textContent = S().btnCreateRoom;
  el("lblCustomRoomName").textContent = S().lblCustomRoomName;
  el("customRoomNameInput").placeholder = S().customRoomNamePlaceholder;
  el("customRoomNameHint").textContent = S().customRoomNameHint;
  el("roomCodeInput").placeholder = S().joinRoomPlaceholder;
  el("roomCodeInput").setAttribute("aria-label", S().joinRoomPlaceholder);
  el("lblOrJoin").textContent = S().lblOrJoin;
  el("btnJoinRoom").textContent = S().btnJoinRoom;
  el("btnWatchRoom").textContent = S().btnWatch;
  el("lblSpectatorsTalk").textContent = S().lblSpectatorsTalk;
  el("btnSpecTalkOn").textContent = S().spectatorsTalkOn;
  el("btnSpecTalkOff").textContent = S().spectatorsTalkOff;
  el("soloLink").textContent = S().soloLink;
  el("lblRoomCode").textContent = S().lblRoomCode;
  el("btnCopyLink").textContent = S().btnCopyLink;
  el("btnShareRoom").textContent = S().btnShareRoom;
  el("lblSeats").textContent = S().lblSeats;
  el("lblSeatHint").textContent = S().lblSeatHint;
  el("btnFillBots").textContent = S().btnFillBots;
  el("lblThrows").textContent = S().lblThrows;
  el("btnThrowsOn").textContent = S().throwsOn;
  el("btnThrowsOff").textContent = S().throwsOff;
  el("lblDealSpeed").textContent = S().lblDealSpeed;
  el("lblBotDiff").textContent = S().lblBotDiff;
  el("btnLeaveLobby").textContent = S().btnLeave;
  el("btnStartGame").textContent = S().btnStartGame;
  el("waitingHostNote").textContent = S().waitingHost;
  el("appFooter").textContent = S().footer;
  const speedLabels = { slow: S().speedSlow, medium: S().speedMedium, fast: S().speedFast };
  document.querySelectorAll("#segSpeed .seg-btn").forEach((b) => (b.textContent = speedLabels[b.dataset.val]));
  const diffLabels = { easy: S().diffEasy, normal: S().diffNormal, hard: S().diffHard };
  document.querySelectorAll("#segDiff .seg-btn").forEach((b) => (b.textContent = diffLabels[b.dataset.val]));
}

function renderConnectionIndicator() {
  const dot = el("lobbyConnDot");
  const txt = el("lobbyConnText");
  if (!dot || !txt) return;
  dot.className = "conn-dot" + (connStatus === "connected" ? "" : connStatus === "reconnecting" ? " reconnecting" : " offline");
  txt.textContent = connStatus === "connected" ? S().connected : connStatus === "reconnecting" ? S().reconnecting : S().disconnected;
}

function renderAll() {
  renderStaticTexts();
  renderConnectionIndicator();
  if (el("removedNotice")) showRemovedNotice();

  const inRoom = !!roomState;
  const previousRoom = lastSavedRoom();
  el("returnRoomCard").classList.toggle("hidden", inRoom || !previousRoom);
  if (previousRoom) {
    el("btnReturnRoom").textContent = lang === "zh"
      ? "回到房间 " + storedRoomName(previousRoom)
      : "Return to room " + storedRoomName(previousRoom);
  }
  const host = inRoom ? roomState.seats.find((s) => s.isHost) : null;
  const hostOffline = !!host && !host.connected;
  const hostNotice = hostOffline
    ? (lang === "zh"
      ? "房主 " + host.name + " 暂时掉线，回来后仍是房主。"
      : "Host " + host.name + " is offline and will remain host on return.")
    : "";
  for (const id of ["lobbyHostOffline", "gameHostOffline"]) {
    el(id).textContent = hostNotice;
    el(id).classList.toggle("hidden", !hostOffline || (id === "lobbyHostOffline"
      ? roomState.status === "playing"
      : roomState.status !== "playing"));
  }
  const inGame = inRoom && roomState.status === "playing" && !!roomState.match;
  const inLobby = inRoom && !inGame;

  el("entryView").classList.toggle("hidden", inRoom);
  el("lobbyView").classList.toggle("hidden", !inLobby);
  el("tableArea").classList.toggle("hidden", !inGame);
  el("handDock").classList.toggle("hidden", !inGame);

  el("roomChip").classList.toggle("hidden", !inRoom);
  el("levelPill").classList.toggle("hidden", !inGame);
  el("trumpPill").classList.toggle("hidden", !inGame);
  el("pointsPill").classList.toggle("hidden", !inGame);
  el("btnSettings").classList.toggle("hidden", !inGame);

  const specChip = el("spectatorChip");
  if (specChip) {
    const specs = inRoom ? roomState.spectators || [] : [];
    specChip.classList.toggle("hidden", !inRoom || (specs.length === 0 && !roomState.isSpectator));
    specChip.textContent = "👀 " + specs.length + (roomState && roomState.isSpectator ? " · " + S().spectatorBadge.replace("👀 ", "") : "");
  }

  if (inRoom) {
    el("roomChip").innerHTML = `<span class="conn-dot ${connStatus === "connected" ? "" : "reconnecting"}"></span>${escapeRoomName(roomDisplayName())}`;
    el("roomChip").title = roomDisplayName();
  }

  renderVoiceBar();
  if (inLobby) renderLobby();
  if (inGame) renderGameTable();
}

function createKickButton(s) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "mini-pill kick-btn";
  btn.dataset.kickSeat = String(s.seat);
  btn.textContent = lang === "zh" ? "踢出" : "Remove";
  btn.setAttribute("aria-label", (lang === "zh" ? "踢出 " : "Remove ") + s.name);
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!roomState?.isHost || s.seat === roomState.mySeat) return;
    const status = roomState.status;
    const target = roomState.seats[s.seat];
    if (target.connected || s.connected) {
      const prompt = lang === "zh"
        ? "确定把 " + s.name + " 踢出房间吗？"
        : "Remove " + s.name + " from the room?";
      if (!window.confirm(prompt)) return;
    }
    sendMsg({
      type: "kick_player", seat: s.seat, name: s.name, status,
      ...(s.playerId ? { playerId: s.playerId } : {}),
    });
    closeModal();
  });
  return btn;
}

function renderLobby() {
  el("lobbyCode").textContent = roomDisplayName();
  el("lobbyCode").classList.toggle("custom-room-name", Array.from(roomDisplayName()).length > 5);
  const url = inviteUrl(roomDisplayName());
  const qrWrap = el("lobbyQr");
  if (qrWrap.dataset.url !== url) {
    qrWrap.innerHTML = renderQrSvg(url);
    qrWrap.dataset.url = url;
  }

  const numPlayers = roomState.seats.length;
  const is6p = numPlayers === 6;
  el("lblSeats").textContent = is6p ? S().lblSeats6 : S().lblSeats;
  el("lblSeatHint").textContent = is6p ? S().lblSeatHint6 : S().lblSeatHint;

  const grid = el("seatsGrid");
  grid.innerHTML = "";
  // 4p: [0,2,1,3] (SN vs EW); 6p: [0,1,2,3,4,5] -> left col Team A (1,3,5), right col Team B (2,4,6)
  const order = is6p ? [0, 1, 2, 3, 4, 5] : [0, 2, 1, 3];
  for (const sIdx of order) {
    const s = roomState.seats[sIdx];
    if (!s) continue;
    const teamClass = sIdx % 2 === 0 ? "team0" : "team1";
    const isMine = sIdx === roomState.mySeat;
    const card = document.createElement("div");
    card.className = `seat-card ${teamClass}${isMine ? " mine" : ""}${speakingSeats.has(sIdx) ? " voice-speaking" : ""}`;
    card.dataset.seat = String(sIdx);

    const dirLabel = is6p ? S().seatDirs6[sIdx] : S().seatDirs[sIdx];
    const teamBadge = is6p
      ? (sIdx % 2 === 0 ? (lang === "zh" ? "A队" : "Team A") : (lang === "zh" ? "B队" : "Team B"))
      : (sIdx % 2 === 0 ? (lang === "zh" ? "南北队" : "S/N") : (lang === "zh" ? "东西队" : "E/W"));

    let statusHtml = "";
    if (s.type === "human") {
      if (s.isHost) statusHtml += `<span class="mini-pill">${S().hostTag}</span>`;
      if (isMine) statusHtml += `<span class="mini-pill">${S().youTag}</span>`;
      if (!s.connected) statusHtml += `<span class="offline-badge">${S().offlineTag}</span>`;
      statusHtml += voiceBadgeHtml(s);
    } else if (s.type === "bot") {
      statusHtml += `<span class="mini-pill">${S().botTag}</span>`;
    }

    const nameText = s.type === "empty" ? S().emptySeat : s.name;
    card.innerHTML = `
      <div class="seat-card-top"><span>${dirLabel} · ${teamBadge}</span><span>${statusHtml}</span></div>
      <div class="seat-card-name">${nameText}</div>
    `;

    if (s.type === "empty") {
      card.addEventListener("click", () =>
        sendMsg(roomState.isSpectator ? { type: "take_seat_from_spectator", seat: sIdx } : { type: "pick_seat", seat: sIdx })
      );
    }

    if (roomState.isHost && !isMine && s.type === "human") {
      const name = card.querySelector(".seat-card-name");
      const row = document.createElement("div");
      row.className = "seat-player-row";
      name.replaceWith(row);
      row.appendChild(name);
      row.appendChild(createKickButton(s));
    }

    if (roomState.isHost && s.type !== "human") {
      const actions = document.createElement("div");
      actions.className = "seat-card-actions";
      const botBtn = document.createElement("button");
      botBtn.type = "button";
      botBtn.className = "mini-pill";
      botBtn.textContent = s.type === "empty" ? S().btnAddBot : S().btnRemoveBot;
      botBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        sendMsg({ type: "toggle_bot", seat: sIdx });
      });
      actions.appendChild(botBtn);
      card.appendChild(actions);
    }

    grid.appendChild(card);
  }

  renderLobbySpectators();
  el("btnFillBots").classList.toggle("hidden", !roomState.isHost);
  el("btnStartGame").classList.toggle("hidden", !roomState.isHost);
  el("waitingHostNote").classList.toggle("hidden", roomState.isHost);

  // Settings active states
  document.querySelectorAll("#segMode .seg-btn").forEach((b) => {
    b.classList.toggle("active", Number(b.dataset.val) === numPlayers);
    b.disabled = !roomState.isHost;
  });
  document.querySelectorAll("#segSpecTalk .seg-btn").forEach((b) => {
    b.classList.toggle("active", String(roomState.settings.spectatorsCanTalk !== false) === b.dataset.val);
    b.disabled = !roomState.isHost;
  });
  document.querySelectorAll("#segThrows .seg-btn").forEach((b) => {
    b.classList.toggle("active", String(roomState.settings.allowThrows) === b.dataset.val);
    b.disabled = !roomState.isHost;
  });
  document.querySelectorAll("#segSpeed .seg-btn").forEach((b) => {
    b.classList.toggle("active", roomState.settings.dealSpeed === b.dataset.val);
    b.disabled = !roomState.isHost;
  });
  document.querySelectorAll("#segDiff .seg-btn").forEach((b) => {
    b.classList.toggle("active", roomState.settings.difficulty === b.dataset.val);
    b.disabled = !roomState.isHost;
  });
}

function renderLobbySpectators() {
  const box = el("spectatorLobbyBox");
  if (!box) return;
  box.innerHTML = "";
  box.classList.remove("hidden");
  renderSpectatorList(box);
  const row = document.createElement("div");
  row.className = "spectator-actions";
  if (roomState.isSpectator) {
    const label = document.createElement("span");
    label.className = "mini-pill";
    label.textContent = S().spectatorYou;
    row.appendChild(label);
    const hasEmpty = roomState.seats.some((s) => s.type === "empty");
    if (hasEmpty) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "mini-pill";
      b.id = "btnSpectatorTakeSeat";
      b.textContent = S().btnTakeSeat;
      b.addEventListener("click", () => sendMsg({ type: "take_seat_from_spectator" }));
      row.appendChild(b);
    }
  } else {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "mini-pill";
    b.id = "btnBecomeSpectator";
    b.textContent = "👀 " + S().btnBecomeSpectator;
    b.addEventListener("click", () => sendMsg({ type: "become_spectator" }));
    row.appendChild(b);
  }
  box.appendChild(row);
}

function canManageOfflineSeat(s) {
  if (!roomState || !s || s.type !== "human" || s.seat === roomState.mySeat) return false;
  if (roomState.isHost) return true;
  const host = roomState.seats.find((seat) => seat.isHost);
  return roomState.status === "playing" && !!host && !host.connected && !s.connected;
}

function visualToSeat(vIdx) {
  const n = roomState && roomState.seats ? roomState.seats.length : 4;
  return (viewAnchorSeat() + vIdx) % n;
}

function renderGameTable() {
  const m = roomState.match;
  const h = m.hand;
  if (!h) return;

  const numPlayers = roomState.seats.length;
  const is6p = numPlayers === 6;
  const handSize = m.handSize || (is6p ? 26 : 25);
  const kittySize = m.kittySize || (is6p ? 6 : 8);
  el("tableFelt").classList.toggle("mode-6p", is6p);

  // HUD
  const lvl0 = LEVELS[m.teamLevels[0]];
  const lvl1 = LEVELS[m.teamLevels[1]];
  el("hudLevels").textContent = S().levelsLabel(lvl0, lvl1, is6p);

  if (h.trumpSuit) {
    const declSeat = h.declaration ? h.declaration.seat : null;
    const who = declSeat != null ? roomState.seats[declSeat]?.name : "";
    el("hudTrump").textContent = S().trumpLabel(h.levelRank, S().suitNames[h.trumpSuit] || h.trumpSuit, who);
  } else {
    el("hudTrump").textContent = S().trumpNone;
  }
  el("hudPoints").textContent = S().defPts(h.defenderPoints);

  const trickPaused = roomState.timers.trickPauseRemainingMs > 0 && !!h.lastTrick;
  const activePlays = trickPaused ? h.lastTrick.plays : h.currentTrick;

  // Hide unused visual seats (v4, v5 in 4-player mode)
  for (let v = 0; v < 6; v++) {
    const seatEl = el(`vseat${v}`);
    if (seatEl) seatEl.classList.toggle("hidden", v >= numPlayers);
  }

  // Render visual seats (4p: 0=bottom, 1=right, 2=top, 3=left; 6p: 0=bottom, 1=right, 2=top-right, 3=top-center, 4=top-left, 5=left)
  for (let v = 0; v < numPlayers; v++) {
    const sIdx = visualToSeat(v);
    const seatInfo = roomState.seats[sIdx];
    const dir = is6p ? S().seatDirs6[sIdx] : S().seatDirs[sIdx];
    const isTurn = m.phase === "playing" && !trickPaused && h.currentTurn === sIdx;
    const isDealer = h.dealer === sIdx;

    const seatEl = el(`vseat${v}`);
    seatEl.classList.toggle("turn-active", isTurn);
    seatEl.classList.toggle("team-ally", is6p && sIdx % 2 === roomState.mySeat % 2);
    seatEl.classList.toggle("team-opp", is6p && sIdx % 2 !== roomState.mySeat % 2);
    seatEl.classList.toggle("voice-speaking", speakingSeats.has(sIdx));
    if (v === 0) el("southInfo").classList.toggle("voice-speaking", speakingSeats.has(sIdx));
    if (v === 0) {
      el("southInfo").classList.toggle("turn-active", isTurn);
      el("vsouthTableName").textContent = `${dir} · ${seatInfo.name}`;
    }

    const nameEl = el(`vname${v}`);
    let nameHtml = `${dir} · ${seatInfo.name}`;
    if (seatInfo.type === "human" && !seatInfo.connected) {
      nameHtml += `<span class="offline-badge">${S().offlineTag}</span>`;
    }
    if (seatInfo.botTakeover) {
      nameHtml += `<span class="takeover-badge">${S().takeoverTag}</span>`;
    }
    nameHtml += voiceBadgeHtml(seatInfo);
    nameEl.innerHTML = nameHtml;

    // Host quick Bot Takeover button right on disconnected seat
    if (canManageOfflineSeat(seatInfo) && (!seatInfo.connected || seatInfo.botTakeover)) {
      const tb = document.createElement("button");
      tb.type = "button";
      tb.className = "takeover-btn";
      tb.textContent = seatInfo.botTakeover ? S().btnCancelTakeover : S().btnTakeover;
      tb.addEventListener("click", () => {
        sendMsg({ type: "bot_takeover", seat: sIdx, enabled: !seatInfo.botTakeover });
      });
      nameEl.appendChild(tb);
    }

    // Show an immediate removal action beside offline players; the room menu
    // also offers removal for online players without covering the table.
    if (roomState.isHost && v !== 0 && seatInfo.type === "human" && !seatInfo.connected) {
      nameEl.appendChild(createKickButton(seatInfo));
    }

    el(`vdealer${v}`).classList.toggle("hidden", !isDealer);
    el(`vdealer${v}`).textContent = S().dealerChip;
    el(`vcnt${v}`).textContent = `${h.handCounts[sIdx]}${S().cardsUnit}`;

    // Winner label
    const winnerEl = el(`vwinner${v}`);
    const isWinner = trickPaused && h.lastTrick.winnerSeat === sIdx;
    winnerEl.classList.toggle("hidden", !isWinner);
    winnerEl.textContent = S().wonTag;

    // Seat declaration cards (during dealing / declare_wait)
    const declSlot = el(`vdecl${v}`);
    declSlot.innerHTML = "";
    const isDeclSeat =
      (m.phase === "dealing" || m.phase === "declare_wait") &&
      h.declaration &&
      h.declaration.seat === sIdx;
    declSlot.classList.toggle("hidden", !isDeclSeat);
    if (isDeclSeat) {
      const box = document.createElement("div");
      box.className = "declaration-cards";
      for (const c of h.declaration.cards) {
        box.appendChild(renderMiniCard(c, h.levelRank, h.trumpSuit));
      }
      declSlot.appendChild(box);
    }

    // Played trick cards
    const slot = el(`vslot${v}`);
    slot.innerHTML = "";
    const entry = activePlays.find((p) => p.seat === sIdx);
    if (entry) {
      const cardsWrap = document.createElement("div");
      cardsWrap.className = "played-cards";
      for (const c of entry.cards) {
        cardsWrap.appendChild(renderMiniCard(c, h.levelRank, h.trumpSuit));
      }
      slot.appendChild(cardsWrap);
    }
  }

  // Status banner
  const banner = el("statusBanner");
  if (m.phase === "dealing") {
    if (roomState.timers.declarePauseRemainingMs > 0) {
      banner.textContent = S().statusDeclarePause(Math.ceil(roomState.timers.declarePauseRemainingMs / 1000));
    } else {
      banner.textContent = S().statusDealing(h.myHand.length, handSize);
    }
  } else if (m.phase === "declare_wait") {
    banner.textContent = S().statusDeclareFinal(Math.max(1, Math.ceil(roomState.timers.declarePauseRemainingMs / 1000)));
  } else if (m.phase === "bury") {
    banner.textContent =
      h.dealer === roomState.mySeat
        ? S().statusBuryMe(kittySize)
        : S().statusBuryOther(roomState.seats[h.dealer]?.name || "", kittySize);
  } else if (m.phase === "playing") {
    if (trickPaused) {
      const wName = roomState.seats[h.lastTrick.winnerSeat]?.name || "";
      banner.textContent = S().statusTrickDone(
        wName,
        h.lastTrick.points,
        Math.max(1, Math.ceil(roomState.timers.trickPauseRemainingMs / 1000))
      );
    } else if (h.currentTurn === roomState.mySeat) {
      banner.textContent = S().statusYourTurn;
    } else {
      banner.textContent = S().statusOtherTurn(roomState.seats[h.currentTurn]?.name || "");
    }
  } else {
    banner.textContent = m.phase === "match_over" ? S().matchOverTitle : S().handSummaryTitle;
  }

  // Always-on 亮主 button & declare bar during dealing/declare_wait
  const inDecl = m.phase === "dealing" || m.phase === "declare_wait";
  const availDecls = h.availableDeclarations || [];
  const dealBtn = el("dealDeclareBtn");
  const declBar = el("declareBar");
  const showDeclPanel =
    inDecl &&
    availDecls.length > 0 &&
    (roomState.timers.declarePauseRemainingMs > 0 &&
      (roomState.timers.declarePauseBy === roomState.mySeat ||
        (roomState.timers.declarePauseBy === -1 && !roomState.timers.declarePassed)));

  dealBtn.classList.toggle("hidden", !inDecl || showDeclPanel);
  dealBtn.textContent = S().btnDeclare;
  dealBtn.classList.toggle("can-declare", availDecls.length > 0);

  declBar.classList.toggle("hidden", !showDeclPanel);
  if (showDeclPanel) {
    declBar.innerHTML = "";
    for (const opt of availDecls) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "act-btn act-declare";
      b.dataset.suit = opt.suit;
      b.dataset.strength = String(opt.strength);
      b.textContent = `${S().btnDeclare} ${S().suitNames[opt.suit]} (${S().kindLabels[opt.kind]})`;
      b.addEventListener("click", () => {
        unlockAudio();
        sendMsg({ type: "declare", suit: opt.suit, strength: opt.strength });
      });
      declBar.appendChild(b);
    }
    const passBtn = document.createElement("button");
    passBtn.type = "button";
    passBtn.className = "act-btn";
    passBtn.id = "btnPassDeclare";
    passBtn.textContent = S().btnPassDeclare;
    passBtn.addEventListener("click", () => sendMsg({ type: "pass_declare" }));
    declBar.appendChild(passBtn);
  }

  // Action buttons
  if (isSpectatorView()) {
    renderSpectatorDock();
    return;
  }
  renderActionButtons(trickPaused);
  // Hand cards
  renderPlayerHand(h);
}

function renderSpectatorDock() {
  const wrap = el("actionButtons");
  wrap.innerHTML = "";
  const n = roomState.seats.length;
  const anchor = viewAnchorSeat();
  const dir = n === 6 ? S().seatDirs6[anchor] : S().seatDirs[anchor];
  const info = document.createElement("div");
  info.className = "spectator-dock-info";
  info.id = "spectatorDockInfo";
  info.innerHTML = `<strong>${S().spectatorBadge}</strong> · ${S().spectatorViewing(dir)}<br><span class="small-note">${S().spectatorNoHands}</span>`;
  wrap.appendChild(info);
  const rot = document.createElement("button");
  rot.type = "button";
  rot.className = "act-btn act-primary";
  rot.id = "btnSpectatorRotate";
  rot.textContent = S().spectatorRotate;
  rot.addEventListener("click", () => {
    spectatorViewSeat = (anchor + 1) % n;
    renderAll();
  });
  wrap.appendChild(rot);
  if (roomState.status === "lobby") {}
  el("handRows").innerHTML = "";
  renderSpectatorList(el("handRows"));
  if (roomState.hostMutedMe) {
    const note = document.createElement("div");
    note.className = "small-note";
    note.textContent = S().spectatorSilencedNote;
    el("handRows").appendChild(note);
  }
}

function renderSpectatorList(container) {
  const specs = roomState.spectators || [];
  const box = document.createElement("div");
  box.className = "spectator-box";
  box.id = container.id === "handRows" ? "spectatorListGame" : "spectatorListLobby";
  const names = specs.map((s) => s.name).join(lang === "zh" ? "，" : ", ");
  const title = document.createElement("div");
  title.className = "spectator-title";
  title.textContent = specs.length ? S().spectatorList(specs.length, "") : S().spectatorNone;
  box.appendChild(title);
  const chips = document.createElement("div");
  chips.className = "spectator-chips";
  for (const s of specs) {
    const chip = document.createElement("span");
    chip.className = "spectator-chip" + (speakingSeats.has(s.voiceId) ? " voice-speaking" : "") + (s.connected ? "" : " offline");
    chip.dataset.specVoice = String(s.voiceId);
    chip.dataset.spectatorId = s.id;
    let txt = "👀 " + s.name;
    if (s.id === roomState.spectatorId) txt += lang === "zh" ? "(你)" : " (you)";
    if (!s.connected) txt += " · " + S().offlineTag;
    chip.textContent = txt;
    if (s.voiceJoined) {
      const b = document.createElement("span");
      b.className = "voice-badge" + (s.voiceMuted || s.silenced ? " muted" : "");
      b.textContent = s.voiceMuted || s.silenced ? "🔇" : "🎙";
      chip.appendChild(b);
    }
    if (s.silenced) {
      const m = document.createElement("span");
      m.className = "offline-badge";
      m.textContent = S().hostMutedTag;
      chip.appendChild(m);
    }
    if (roomState.isHost && s.id !== roomState.spectatorId) {
      const mb = document.createElement("button");
      mb.type = "button";
      mb.className = "mini-pill spec-mute-btn";
      mb.textContent = s.hostMuted ? S().btnUnmuteSpectator : S().btnMuteSpectator;
      mb.addEventListener("click", () => sendMsg({ type: "mute_spectator", spectatorId: s.id, muted: !s.hostMuted }));
      chip.appendChild(mb);
      const kb = document.createElement("button");
      kb.type = "button";
      kb.className = "mini-pill kick-btn spec-kick-btn";
      kb.textContent = lang === "zh" ? "踢出" : "Remove";
      kb.addEventListener("click", () => sendMsg({ type: "kick_spectator", spectatorId: s.id }));
      chip.appendChild(kb);
    }
    chips.appendChild(chip);
  }
  box.appendChild(chips);
  container.appendChild(box);
  return box;
}

function renderActionButtons(trickPaused) {
  const wrap = el("actionButtons");
  wrap.innerHTML = "";
  const m = roomState.match;
  const h = m.hand;

  if (m.phase === "bury" && h.dealer === roomState.mySeat) {
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "act-btn";
    clearBtn.textContent = S().btnClear;
    clearBtn.disabled = selectedIds.size === 0;
    clearBtn.addEventListener("click", () => {
      selectedIds.clear();
      renderGameTable();
    });

    const buryBtn = document.createElement("button");
    buryBtn.type = "button";
    buryBtn.className = "act-btn act-primary";
    buryBtn.id = "btnBuryConfirm";
    const kSize = (m && m.kittySize) || (roomState.seats.length === 6 ? 6 : 8);
    buryBtn.textContent = S().btnBury(selectedIds.size, kSize);
    buryBtn.disabled = selectedIds.size !== kSize;
    buryBtn.addEventListener("click", () => {
      unlockAudio();
      sendMsg({ type: "bury", cardIds: Array.from(selectedIds) });
    });

    wrap.appendChild(clearBtn);
    wrap.appendChild(buryBtn);
    return;
  }

  if (m.phase === "playing" && trickPaused) {
    const contBtn = document.createElement("button");
    contBtn.type = "button";
    contBtn.className = "act-btn act-primary";
    contBtn.id = "btnContinueTrick";
    contBtn.disabled = roomState.timers.trickContinued;
    contBtn.textContent = roomState.timers.trickContinued
      ? (lang === "zh" ? "等待其他玩家…" : "Waiting…")
      : S().btnContinue;
    contBtn.addEventListener("click", () => sendMsg({ type: "continue_trick" }));
    wrap.appendChild(contBtn);
    return;
  }

  if (m.phase === "playing" && !trickPaused && h.currentTurn === roomState.mySeat) {
    const hintBtn = document.createElement("button");
    hintBtn.type = "button";
    hintBtn.className = "act-btn";
    hintBtn.id = "btnHint";
    hintBtn.textContent = S().btnHint;
    hintBtn.addEventListener("click", () => {
      selectedIds.clear();
      if (h.currentTrick.length > 0) {
        const suggested = buildLegalFollow(h.myHand, h.currentTrick[0].cards, h.levelRank, h.trumpSuit, false);
        for (const c of suggested) selectedIds.add(c.id);
      } else if (h.myHand.length > 0) {
        const sorted = sortHand(h.myHand, h.levelRank, h.trumpSuit);
        selectedIds.add(sorted[0].id);
      }
      renderGameTable();
    });

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "act-btn";
    clearBtn.textContent = S().btnClear;
    clearBtn.disabled = selectedIds.size === 0;
    clearBtn.addEventListener("click", () => {
      selectedIds.clear();
      renderGameTable();
    });

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "act-btn act-primary";
    playBtn.id = "btnPlayCards";
    playBtn.textContent = S().btnPlay;
    playBtn.disabled = selectedIds.size === 0;
    playBtn.addEventListener("click", () => {
      unlockAudio();
      sendMsg({ type: "play", cardIds: Array.from(selectedIds) });
    });

    wrap.appendChild(hintBtn);
    wrap.appendChild(clearBtn);
    wrap.appendChild(playBtn);
    return;
  }

  if (m.phase === "hand_summary" || m.phase === "match_over") {
    const sumBtn = document.createElement("button");
    sumBtn.type = "button";
    sumBtn.className = "act-btn act-primary";
    sumBtn.textContent = m.phase === "match_over" ? S().btnNewMatch : S().btnNextHand;
    sumBtn.addEventListener("click", () => sendMsg({ type: "next_hand" }));
    wrap.appendChild(sumBtn);
  }
}

function renderPlayerHand(h) {
  const container = el("handRows");
  container.innerHTML = "";
  const sorted = sortHand(h.myHand || [], h.levelRank, h.trumpSuit);
  if (sorted.length === 0) return;

  // Match Sheng Ji Solo: overlap cards in 1, 2, or 3 balanced rows.
  const numRows = sorted.length > 25 ? 3 : sorted.length > 12 ? 2 : 1;
  const rows = [];
  const baseSize = Math.ceil(sorted.length / numRows);
  for (let i = 0; i < sorted.length; i += baseSize) {
    rows.push(sorted.slice(i, i + baseSize));
  }

  const measured = container.clientWidth - 8;
  const availW = measured > 0 ? Math.min(measured, 540) : Math.min(window.innerWidth, 560) - 20;
  const cardW = 46;

  for (const rowCards of rows) {
    const row = document.createElement("div");
    row.className = "hand-row";
    let overlap = 0;
    if (rowCards.length > 1) {
      const needed = rowCards.length * cardW;
      overlap = needed > availW
        ? Math.floor((availW - needed) / (rowCards.length - 1)) - 1
        : -4;
    }
    rowCards.forEach((c, idx) => {
      const cardEl = renderHandCard(c, h.levelRank, h.trumpSuit, selectedIds.has(c.id));
      if (idx > 0) cardEl.style.marginLeft = overlap + "px";
      cardEl.style.zIndex = String(idx + 1);
      row.appendChild(cardEl);
    });
    container.appendChild(row);
  }
}

// Track the visible viewport as Safari's address and bottom toolbars change.
function syncVisibleViewport() {
  const vv = window.visualViewport;
  if (vv && Math.abs(vv.scale - 1) > 0.01) return;
  const height = vv ? Math.min(window.innerHeight, vv.height) : window.innerHeight;
  const app = el("app");
  app.style.height = Math.round(height) + "px";
  app.style.maxHeight = Math.round(height) + "px";
  app.classList.toggle("short-screen", height <= 720);
  app.classList.toggle("very-short-screen", height <= 600);
}

// ---------------------------------------------------------------------------
// Modals
// ---------------------------------------------------------------------------

function openModal(title, htmlOrNode) {
  el("modalTitle").textContent = title;
  const body = el("modalBody");
  body.innerHTML = "";
  if (typeof htmlOrNode === "string") body.innerHTML = htmlOrNode;
  else body.appendChild(htmlOrNode);
  el("modalBackdrop").classList.remove("hidden");
}

function closeModal() {
  el("modalBackdrop").classList.add("hidden");
}

function openRoomModal() {
  if (!roomState) return;
  const wrap = document.createElement("div");
  const url = inviteUrl(roomDisplayName());
  wrap.innerHTML = `
    <div class="lobby-code-box" style="margin-bottom:12px;">
      <div>
        <div class="field-label">${S().lblRoomCode}</div>
        <div class="lobby-code-big ${Array.from(roomDisplayName()).length > 5 ? "custom-room-name" : ""}">${escapeRoomName(roomDisplayName())}</div>
      </div>
      <div class="qr-wrap">${renderQrSvg(url)}</div>
    </div>
    <div class="share-actions" style="margin-bottom:14px;">
      <button type="button" class="btn btn-secondary" id="modalCopyBtn">${S().btnCopyLink}</button>
    </div>
    <div id="modalSeatList" style="display:flex;flex-direction:column;gap:8px;margin-bottom:14px;"></div>
    <div id="modalSpectatorList" style="margin-bottom:14px;"></div>
    <div style="display:flex;gap:8px;">
      ${roomState.isHost && roomState.status === "playing" ? `<button type="button" class="btn btn-secondary" id="modalBackLobby" style="flex:1;">${S().btnBackLobby}</button>` : ""}
      <button type="button" class="btn btn-secondary" id="modalLeaveBtn" style="flex:1;">${S().btnLeave}</button>
    </div>
  `;
  openModal(S().roomModalTitle, wrap);

  const list = el("modalSeatList");
  for (const s of roomState.seats) {
    const row = document.createElement("div");
    row.style.cssText = "display:flex;justify-content:space-between;align-items:center;padding:8px 10px;border-radius:8px;background:rgba(255,255,255,0.07);font-size:13px;";
    const statusText = s.type === "bot" ? S().botTag : s.connected ? S().connected : S().offlineTag;
    const dirStr = roomState.seats.length === 6 ? S().seatDirs6[s.seat] : S().seatDirs[s.seat];
    row.innerHTML = `<span>${dirStr} · ${s.name || S().emptySeat} (${statusText})</span>`;
    const actions = document.createElement("div");
    actions.className = "room-player-actions";
    row.appendChild(actions);
    if (canManageOfflineSeat(s)) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "mini-pill";
      btn.textContent = s.botTakeover ? S().btnCancelTakeover : S().btnTakeover;
      btn.addEventListener("click", () => {
        sendMsg({ type: "bot_takeover", seat: s.seat, enabled: !s.botTakeover });
        closeModal();
      });
      actions.appendChild(btn);
    }
    if (roomState.isHost && s.type === "human" && s.seat !== roomState.mySeat) {
      actions.appendChild(createKickButton(s));
    }
    list.appendChild(row);
  }

  renderSpectatorList(el("modalSpectatorList"));
  el("modalCopyBtn").addEventListener("click", () => copyInviteLink());
  el("modalLeaveBtn").addEventListener("click", leaveRoom);
  const backBtn = el("modalBackLobby");
  if (backBtn) {
    backBtn.addEventListener("click", () => {
      sendMsg({ type: "return_lobby" });
      closeModal();
    });
  }
}

function openSettingsModal() {
  if (!roomState) return;
  const wrap = document.createElement("div");
  wrap.innerHTML = `
    <div class="lobby-setting-row">
      <span class="field-label">${S().lblThrows}</span>
      <div class="seg-group" id="mSegThrows">
        <button type="button" class="seg-btn ${roomState.settings.allowThrows ? "active" : ""}" data-val="true">${S().throwsOn}</button>
        <button type="button" class="seg-btn ${!roomState.settings.allowThrows ? "active" : ""}" data-val="false">${S().throwsOff}</button>
      </div>
    </div>
    <div class="lobby-setting-row">
      <span class="field-label">${S().lblDealSpeed}</span>
      <div class="seg-group" id="mSegSpeed">
        <button type="button" class="seg-btn ${roomState.settings.dealSpeed === "slow" ? "active" : ""}" data-val="slow">${S().speedSlow}</button>
        <button type="button" class="seg-btn ${roomState.settings.dealSpeed === "medium" ? "active" : ""}" data-val="medium">${S().speedMedium}</button>
        <button type="button" class="seg-btn ${roomState.settings.dealSpeed === "fast" ? "active" : ""}" data-val="fast">${S().speedFast}</button>
      </div>
    </div>
    <p class="small-note" style="margin-top:10px;">${roomState.isHost ? "" : (lang === "zh" ? "仅房主可修改房间规则" : "Only the host can change room settings")}</p>
  `;
  openModal(S().settingsModalTitle, wrap);
  wrap.querySelectorAll("#mSegThrows .seg-btn").forEach((b) => {
    b.disabled = !roomState.isHost;
    b.addEventListener("click", () => {
      sendMsg({ type: "update_settings", settings: { allowThrows: b.dataset.val === "true" } });
      closeModal();
    });
  });
  wrap.querySelectorAll("#mSegSpeed .seg-btn").forEach((b) => {
    b.disabled = !roomState.isHost;
    b.addEventListener("click", () => {
      sendMsg({ type: "update_settings", settings: { dealSpeed: b.dataset.val } });
      closeModal();
    });
  });
}

function openHandSummaryModal() {
  const m = roomState?.match;
  const o = m?.hand?.outcome;
  if (!o) return;
  const wrap = document.createElement("div");
  const winnerText =
    o.winningTeam === 0
      ? (roomState.seats.length === 6 ? (lang === "zh" ? "A队获胜" : "Team A won") : (lang === "zh" ? "南北队获胜" : "South/North won"))
      : (roomState.seats.length === 6 ? (lang === "zh" ? "B队获胜" : "Team B won") : (lang === "zh" ? "东西队获胜" : "East/West won"));
  const lvlText = S().levelsLabel(LEVELS[o.newLevels[0]], LEVELS[o.newLevels[1]], roomState.seats.length === 6);

  wrap.innerHTML = `
    <div style="text-align:center;margin-bottom:12px;">
      <div style="font-size:20px;font-weight:800;color:var(--gold);">${winnerText}${o.levelsGained > 0 ? ` (+${o.levelsGained}${lang === "zh" ? "级" : " lvl"})` : ""}</div>
      <div style="font-size:13px;color:rgba(255,255,255,0.8);margin-top:4px;">${lvlText}</div>
    </div>
    <div style="background:rgba(255,255,255,0.06);border-radius:10px;padding:10px;font-size:13px;display:flex;flex-direction:column;gap:6px;margin-bottom:12px;">
      <div>${lang === "zh" ? "闲家牌面得分" : "Defender trick points"}: <strong>${o.defenderTrickPoints}</strong></div>
      <div>${lang === "zh" ? "扣底分 × 倍数" : "Kitty bonus"}: <strong>${o.kittyRawPoints} × ${o.kittyMultiplier} = ${o.kittyBonusPoints}</strong></div>
      <div>${lang === "zh" ? "闲家总得分" : "Total defender points"}: <strong>${o.totalDefenderPoints}</strong></div>
    </div>
    <div id="summaryKitty" class="played-cards" style="justify-content:center;margin-bottom:14px;"></div>
    <div style="display:flex;gap:8px;">
      ${roomState.isSpectator && !roomState.isHost ? "" : `<button type="button" class="btn btn-primary full-btn" id="btnModalNextHand">${m.phase === "match_over" ? S().btnNewMatch : S().btnNextHand}</button>`}
    </div>
  `;
  openModal(m.phase === "match_over" ? S().matchOverTitle : S().handSummaryTitle, wrap);

  const kWrap = el("summaryKitty");
  if (m.hand.kitty) {
    for (const c of m.hand.kitty) {
      kWrap.appendChild(renderMiniCard(c, m.hand.levelRank, m.hand.trumpSuit));
    }
  }
  el("btnModalNextHand")?.addEventListener("click", () => {
    sendMsg({ type: "next_hand" });
    closeModal();
  });
}

async function copyInviteLink() {
  if (!roomState) return;
  const url = inviteUrl(roomDisplayName());
  try {
    await navigator.clipboard.writeText(url);
    showDeclToast(S().copied);
    el("btnCopyLink").textContent = S().copied;
    setTimeout(() => (el("btnCopyLink").textContent = S().btnCopyLink), 1800);
  } catch {
    prompt(S().btnCopyLink, url);
  }
}

async function shareRoom() {
  if (!roomState) return;
  const url = inviteUrl(roomDisplayName());
  if (navigator.share) {
    try {
      await navigator.share({
        title: S().entryTitle,
        text: lang === "zh" ? `来打升级！房间号：${roomDisplayName()}` : `Join my Sheng Ji room: ${roomDisplayName()}`,
        url,
      });
      return;
    } catch {}
  }
  copyInviteLink();
}

// ---------------------------------------------------------------------------
// Init & Event Wiring
// ---------------------------------------------------------------------------

function init() {
  const savedNick = storeGet(STORAGE_NICK);
  if (savedNick) el("nicknameInput").value = savedNick;

  document.querySelectorAll("#entryModeSeg .seg-btn").forEach((b) => {
    b.addEventListener("click", () => {
      selectedCreateMode = Number(b.dataset.val) === 6 ? 6 : 4;
      document.querySelectorAll("#entryModeSeg .seg-btn").forEach((btn) =>
        btn.classList.toggle("active", Number(btn.dataset.val) === selectedCreateMode)
      );
    });
  });
  document.querySelectorAll("#segSpecTalk .seg-btn").forEach((b) => {
    b.addEventListener("click", () => sendMsg({ type: "update_settings", settings: { spectatorsCanTalk: b.dataset.val === "true" } }));
  });
  el("spectatorChip").addEventListener("click", () => openRoomModal());
  document.querySelectorAll("#segMode .seg-btn").forEach((b) => {
    b.addEventListener("click", () => {
      sendMsg({ type: "update_settings", numPlayers: Number(b.dataset.val) === 6 ? 6 : 4 });
    });
  });
  const doJoinVoice = async () => {
    if (!roomState || !roomCode || !playerToken) return;
    unlockAudio();
    const ok = await voice.join({
      roomCode,
      token: playerToken,
      mySeat: myVoiceId(),
      seats: voiceMembers(),
      silentAuto: false,
    });
    if (ok) setVoiceWanted(roomCode, true);
    unlockAudio();
    voice.retryPlayback(true);
  };
  el("btnVoiceJoin").addEventListener("click", doJoinVoice);
  el("btnVoiceRejoin").addEventListener("click", doJoinVoice);
  el("btnVoiceMute").addEventListener("click", () => voice.toggleMute());
  el("btnVoiceSpeaker").addEventListener("click", () => voice.toggleSpeaker());
  el("btnVoiceEnableSound").addEventListener("click", () => {
    unlockAudio();
    voice.retryPlayback(true);
  });
  // Hidden diagnostics: open with ?debug=voice, or tap the "N人在语音" count 5 times.
  const debugEnabledByUrl = new URLSearchParams(location.search).get("debug") === "voice";
  let debugVisible = debugEnabledByUrl;
  let debugTaps = [];
  let debugTimer = null;
  const refreshDebug = async () => {
    const panel = el("voiceDebug");
    if (!panel) return;
    panel.classList.toggle("hidden", !debugVisible || !roomState);
    if (!debugVisible) return;
    panel.textContent = await voice.getDiagnostics();
  };
  if (debugEnabledByUrl) setInterval(refreshDebug, 1000);
  el("voicePeerCount").addEventListener("click", () => {
    const now = Date.now();
    debugTaps = debugTaps.filter((t) => now - t < 2500);
    debugTaps.push(now);
    if (debugTaps.length >= 5) {
      debugTaps = [];
      debugVisible = !debugVisible;
      if (debugTimer) clearInterval(debugTimer);
      debugTimer = debugVisible ? setInterval(refreshDebug, 1000) : null;
      refreshDebug();
    }
  });
  el("btnVoiceLeave").addEventListener("click", () => {
    if (roomCode) setVoiceWanted(roomCode, false);
    voice.leave({ notifyServer: true });
  });
  el("btnCreateRoom").addEventListener("click", createRoom);
  el("customRoomNameInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing && !el("btnCreateRoom").disabled) createRoom();
  });
  el("btnReturnRoom").addEventListener("click", () => {
    const code = lastSavedRoom();
    if (code) {
      unlockAudio();
      clearEntryError();
      enterRoom(code, getRoomToken(code));
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") resumeConnection();
  });
  window.addEventListener("pageshow", resumeConnection);
  window.addEventListener("online", resumeConnection);
  window.addEventListener("popstate", () => {
    const code = canonicalRoomCode(new URLSearchParams(window.location.search).get("room") || "");
    if (code === roomCode) return;
    if (ROOM_CODE_RE.test(code) && getRoomToken(code)) enterRoom(code, getRoomToken(code));
    else resetToHome(ROOM_CODE_RE.test(code) ? code : null);
  });
  el("btnJoinRoom").addEventListener("click", () => joinRoomByCode(el("roomCodeInput").value));
  el("btnWatchRoom").addEventListener("click", () => joinRoomByCode(el("roomCodeInput").value, null, true));
  el("roomCodeInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") joinRoomByCode(el("roomCodeInput").value);
  });

  el("btnCopyLink").addEventListener("click", copyInviteLink);
  el("btnShareRoom").addEventListener("click", shareRoom);
  el("btnFillBots").addEventListener("click", () => sendMsg({ type: "fill_bots" }));
  el("btnStartGame").addEventListener("click", () => {
    unlockAudio();
    sendMsg({ type: "start_game" });
  });
  el("btnLeaveLobby").addEventListener("click", leaveRoom);
  el("roomChip").addEventListener("click", openRoomModal);

  document.querySelectorAll("#segThrows .seg-btn").forEach((b) => {
    b.addEventListener("click", () =>
      sendMsg({ type: "update_settings", settings: { allowThrows: b.dataset.val === "true" } })
    );
  });
  document.querySelectorAll("#segSpeed .seg-btn").forEach((b) => {
    b.addEventListener("click", () =>
      sendMsg({ type: "update_settings", settings: { dealSpeed: b.dataset.val } })
    );
  });
  document.querySelectorAll("#segDiff .seg-btn").forEach((b) => {
    b.addEventListener("click", () =>
      sendMsg({ type: "update_settings", settings: { difficulty: b.dataset.val } })
    );
  });

  el("dealDeclareBtn").addEventListener("click", () => {
    unlockAudio();
    sendMsg({ type: "pause_declare" });
  });

  el("btnLang").addEventListener("click", () => {
    lang = lang === "zh" ? "en" : "zh";
    storeSet(STORAGE_LANG, lang);
    renderAll();
  });

  el("btnSound").addEventListener("click", () => {
    soundEnabled = !soundEnabled;
    storeSet(STORAGE_SOUND, String(soundEnabled));
    renderStaticTexts();
  });

  el("btnRules").addEventListener("click", () => openModal(S().rulesModalTitle, S().rulesHtml));
  el("btnSettings").addEventListener("click", openSettingsModal);
  el("modalClose").addEventListener("click", closeModal);
  el("modalBackdrop").addEventListener("click", (e) => {
    if (e.target === el("modalBackdrop")) closeModal();
  });

  // Smooth local countdown tick for declare/trick timers
  countdownInterval = setInterval(() => {
    if (!roomState || roomState.status !== "playing") return;
    let changed = false;
    if (roomState.timers.declarePauseRemainingMs > 0) {
      roomState.timers.declarePauseRemainingMs = Math.max(0, roomState.timers.declarePauseRemainingMs - 500);
      changed = true;
    }
    if (roomState.timers.trickPauseRemainingMs > 0) {
      roomState.timers.trickPauseRemainingMs = Math.max(0, roomState.timers.trickPauseRemainingMs - 500);
      changed = true;
    }
    if (changed) renderGameTable();
  }, 500);

  const onViewportChange = () => {
    syncVisibleViewport();
    if (roomState?.status === "playing" && roomState.match?.hand) {
      renderPlayerHand(roomState.match.hand);
    }
  };
  window.addEventListener("resize", onViewportChange);
  window.addEventListener("orientationchange", onViewportChange);
  window.addEventListener("pageshow", onViewportChange);
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", onViewportChange);
  }
  syncVisibleViewport();

  // Check ?room=ABCD query param
  const params = new URLSearchParams(window.location.search);
  const urlRoom = params.get("room");
  if (urlRoom) {
    const clean = canonicalRoomCode(urlRoom);
    const display = urlRoom.trim().normalize("NFC");
    if (ROOM_CODE_RE.test(clean)) {
      if (!storeGet("shengji_online_room_name_" + clean)) rememberRoomName(clean, display);
      updateRoomUrl(clean);
    }
    el("roomCodeInput").value = ROOM_CODE_RE.test(clean) ? (storeGet("shengji_online_room_name_" + clean) || display) : display;
    const savedToken = getRoomToken(clean);
    if (savedToken) {
      // Auto-rejoin existing seat!
      enterRoom(clean, savedToken);
    }
  }

  renderAll();
}

init();
