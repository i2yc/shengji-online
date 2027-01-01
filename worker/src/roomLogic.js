// Pure authoritative room state machine for Sheng Ji Online (升级联机版).
// Shared by the Cloudflare Durable Object and Node unit tests.

import {
  createMatchState,
  startNewHand,
  dealOneCard,
  getAvailableDeclarations,
  applyDeclaration,
  finalizeDeclarationAndGiveKitty,
  applyKittyBurial,
  executePlay,
} from "../../src/engine/index.js";
import {
  chooseDeclaration,
  chooseKittyBurial,
  chooseKittyBurialHeuristic,
  choosePlay,
  choosePlayHeuristic,
  createBurialSearch,
  createPlaySearch,
  finishSearch,
  stepSearchWork,
  WORKER_STEP_UNITS,
} from "../../src/ai/index.js";

// Workers do not advance the clock during synchronous execution. Use fixed work
// budgets, and give initialization, searching, and committing separate alarms.
const BOT_SLICE_DELAY_MS = 5;
const BOT_MAX_SLICES = 60;
const pendingHardSearches = new WeakMap();

// Smaller fixed budgets warm the isolate gradually without relying on a clock.
let workerSearchAlarms = 0;

export function getOnlineHardSearchOptions(matchState, burying = false) {
  const six = matchState.hand.hands.length === 6;
  if (burying) {
    return {
      maxSamples: six ? 3 : 4,
      maxCandidates: 3,
      burialHorizon: 4,
    };
  }
  const endgame = matchState.hand.hands[matchState.hand.currentTurn].length <= 6;
  return {
    maxSamples: endgame ? (six ? 10 : 12) : (six ? 16 : 18),
    maxCandidates: 5,
    horizon: 1,
    endgameCards: 6,
    prune: true,
  };
}

export const SEAT_BOT_NAMES = [
  "电脑·南",
  "电脑·东",
  "电脑·北",
  "电脑·西",
  "电脑·东北",
  "电脑·西南",
];

export const DEAL_ROUND_DELAYS = {
  slow: 900,
  medium: 500,
  fast: 200,
};

export const ROOM_IDLE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const DECLARE_AUTO_PAUSE_MS = 5500;
export const DECLARE_MANUAL_PAUSE_MS = 8000;
export const DECLARE_FINAL_WAIT_MS = 6500;
export const TRICK_PAUSE_MS = 4500;
export const BOT_ACTION_DELAY_MS = 550;
export const MAX_SPECTATORS = 4; // 旁观人数上限
export const SPECTATOR_VOICE_BASE = 100; // spectator voice peer ids start here (seats are 0..5)

export function createRoomState(code, hostName, hostToken, now = Date.now(), numPlayers = 4) {
  const n = numPlayers === 6 ? 6 : 4;
  const cleanName = sanitizeName(hostName) || "房主";
  const seats = Array.from({ length: n }, (_, seat) => ({
    seat,
    type: "empty",
    name: "",
    token: null,
    connected: false,
    disconnectedAt: null,
    botTakeover: false,
    voiceJoined: false,
    voiceMuted: false,
  }));
  seats[0] = {
    seat: 0,
    type: "human",
    name: cleanName,
    token: hostToken,
    connected: false,
    disconnectedAt: null,
    botTakeover: false,
    voiceJoined: false,
    voiceMuted: false,
  };

  return {
    code,
    createdAt: now,
    lastActivityAt: now,
    hostToken,
    status: "lobby", // lobby | playing
    settings: {
      numPlayers: n,
      allowThrows: true,
      dealSpeed: "medium",
      difficulty: "normal",
      spectatorsCanTalk: true,
    },
    seats,
    spectators: [],
    nextSpectatorVoiceId: SPECTATOR_VOICE_BASE,
    match: null,
    timers: {
      nextDealAt: null,
      declarePauseUntil: null,
      declarePauseBy: null,
      declarePassedSeats: [],
      trickPauseUntil: null,
      trickContinueSeats: [],
      botActionAt: null,
    },
    eventSeq: 0,
    lastEvent: null,
  };
}

export function sanitizeName(raw) {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\r\n\t]/g, " ").trim().slice(0, 16);
}

function sameNickname(a, b) {
  return sanitizeName(a).normalize("NFKC").toLowerCase() === sanitizeName(b).normalize("NFKC").toLowerCase();
}

export function findSeatByToken(room, token) {
  if (!token) return -1;
  return room.seats.findIndex((s) => s.type === "human" && s.token === token);
}

export function isBotControlled(room, seat) {
  const s = room.seats[seat];
  if (!s) return false;
  return s.type === "bot" || (s.type === "human" && s.botTakeover);
}

function emitEvent(room, evt) {
  room.eventSeq = (room.eventSeq || 0) + 1;
  room.lastEvent = { seq: room.eventSeq, ...evt };
}

function declKey(o) {
  return `${o.suit}:${o.strength}`;
}

export function wasRemoved(room, token) {
  return typeof token === "string" && (room.removedPlayers || []).some((p) => p.token === token);
}

export function findSpectatorByToken(room, token) {
  if (!token) return -1;
  return (room.spectators || []).findIndex((s) => s.token === token);
}

/** True if the token belongs to a seated human or a spectator. */
export function isRoomMember(room, token) {
  return findSeatByToken(room, token) !== -1 || findSpectatorByToken(room, token) !== -1;
}

function makeSpectator(room, name, token) {
  const voiceId = room.nextSpectatorVoiceId || SPECTATOR_VOICE_BASE;
  room.nextSpectatorVoiceId = voiceId + 1;
  return {
    id: crypto.randomUUID(),
    voiceId,
    name,
    token,
    connected: true,
    disconnectedAt: null,
    voiceJoined: false,
    voiceMuted: false,
    hostMuted: false,
  };
}

function spectatorSlotsUsed(room) {
  return (room.spectators || []).length;
}

/**
 * Join (or reconnect) as a spectator. Allowed in the lobby, when all seats are full,
 * and while a game is in progress.
 */
export function joinAsSpectator(room, name, token, now = Date.now()) {
  if (wasRemoved(room, token)) return { ok: false, error: "removed_by_host" };
  if (!Array.isArray(room.spectators)) room.spectators = [];
  room.lastActivityAt = now;
  const cleanName = sanitizeName(name);

  const si = findSpectatorByToken(room, token);
  if (si !== -1) {
    const sp = room.spectators[si];
    sp.connected = true;
    sp.disconnectedAt = null;
    return { ok: true, spectator: true, spectatorId: sp.id, token: sp.token, reconnected: true };
  }
  // A seated player reconnecting with the spectator button keeps their seat.
  const seat = findSeatByToken(room, token);
  if (seat !== -1) {
    const r = joinRoom(room, name, token, null, now);
    return { ...r, spectator: false };
  }

  // Nickname reclaim for an offline spectator (same room, same nickname).
  if (cleanName) {
    const off = room.spectators.find((s) => !s.connected && sameNickname(s.name, cleanName));
    if (off) {
      off.connected = true;
      off.disconnectedAt = null;
      return { ok: true, spectator: true, spectatorId: off.id, token: off.token, reconnected: true, reclaimed: true };
    }
    const seatMatch = room.seats.some((s) => s.type === "human" && sameNickname(s.name, cleanName) && !s.connected);
    if (seatMatch) {
      const r = joinRoom(room, name, token, null, now);
      return { ...r, spectator: false };
    }
  }

  if (spectatorSlotsUsed(room) >= MAX_SPECTATORS) return { ok: false, error: "spectators_full" };
  const sp = makeSpectator(room, cleanName || `旁观${room.spectators.length + 1}`, token);
  room.spectators.push(sp);
  emitEvent(room, { type: "spectator_joined", name: sp.name });
  return { ok: true, spectator: true, spectatorId: sp.id, token, reconnected: false };
}

/** Lobby: a seated player becomes a spectator (their seat is freed). */
export function becomeSpectator(room, token, now = Date.now()) {
  if (room.status !== "lobby") return { ok: false, error: "wrong_phase" };
  const seat = findSeatByToken(room, token);
  if (seat === -1) return { ok: false, error: "not_in_room" };
  if (!Array.isArray(room.spectators)) room.spectators = [];
  if (spectatorSlotsUsed(room) >= MAX_SPECTATORS) return { ok: false, error: "spectators_full" };
  const p = room.seats[seat];
  const sp = makeSpectator(room, p.name, token);
  sp.voiceJoined = !!p.voiceJoined;
  sp.voiceMuted = !!p.voiceMuted;
  room.spectators.push(sp);
  room.seats[seat] = { seat, type: "empty", name: "", token: null, connected: false, disconnectedAt: null, botTakeover: false };
  room.lastActivityAt = now;
  emitEvent(room, { type: "became_spectator", seat, name: sp.name });
  return { ok: true, spectator: true, voiceId: sp.voiceId };
}

/** Lobby: a spectator takes an empty seat. */
export function spectatorTakeSeat(room, token, targetSeat = null, now = Date.now()) {
  if (room.status !== "lobby") return { ok: false, error: "wrong_phase" };
  const si = findSpectatorByToken(room, token);
  if (si === -1) return { ok: false, error: "not_spectator" };
  let target = -1;
  if (Number.isInteger(targetSeat)) {
    if (targetSeat < 0 || targetSeat >= room.seats.length) return { ok: false, error: "invalid_seat" };
    if (room.seats[targetSeat].type !== "empty") return { ok: false, error: "seat_taken" };
    target = targetSeat;
  } else {
    target = room.seats.findIndex((s) => s.type === "empty");
  }
  if (target === -1) return { ok: false, error: "room_full" };
  const sp = room.spectators[si];
  room.spectators.splice(si, 1);
  room.seats[target] = {
    seat: target,
    type: "human",
    name: sp.name,
    token: sp.token,
    playerId: crypto.randomUUID(),
    connected: sp.connected,
    disconnectedAt: null,
    botTakeover: false,
    voiceJoined: !!sp.voiceJoined,
    voiceMuted: !!sp.voiceMuted,
  };
  room.lastActivityAt = now;
  emitEvent(room, { type: "spectator_seated", seat: target, name: sp.name });
  return { ok: true, seat: target };
}

export function kickSpectator(room, token, spectatorId, now = Date.now()) {
  if (token !== room.hostToken) return { ok: false, error: "host_only" };
  const si = (room.spectators || []).findIndex((s) => s.id === spectatorId);
  if (si === -1) return { ok: false, error: "spectator_not_found" };
  const sp = room.spectators[si];
  if (sp.token === room.hostToken) return { ok: false, error: "cannot_kick_self" };
  room.spectators.splice(si, 1);
  room.removedPlayers = [...(room.removedPlayers || []), { token: sp.token, name: sp.name, spectator: true, removedAt: now }];
  room.lastActivityAt = now;
  emitEvent(room, { type: "spectator_kicked", name: sp.name });
  return { ok: true, removedToken: sp.token, voiceId: sp.voiceId };
}

export function setSpectatorHostMute(room, token, spectatorId, muted, now = Date.now()) {
  if (token !== room.hostToken) return { ok: false, error: "host_only" };
  const sp = (room.spectators || []).find((s) => s.id === spectatorId);
  if (!sp) return { ok: false, error: "spectator_not_found" };
  sp.hostMuted = !!muted;
  room.lastActivityAt = now;
  emitEvent(room, { type: "spectator_muted", name: sp.name, muted: sp.hostMuted });
  return { ok: true };
}

/** Whether this member is allowed to be heard (spectators can be muted by host or room setting). */
export function isVoiceSilenced(room, member) {
  if (!member || !member.spectator) return false;
  return !!member.ref.hostMuted || room.settings?.spectatorsCanTalk === false;
}

export function findVoiceMember(room, voiceId) {
  if (!Number.isInteger(voiceId)) return null;
  if (voiceId >= 0 && voiceId < room.seats.length) {
    const s = room.seats[voiceId];
    return { spectator: false, ref: s, voiceId, token: s.token, human: s.type === "human" };
  }
  const sp = (room.spectators || []).find((s) => s.voiceId === voiceId);
  if (sp) return { spectator: true, ref: sp, voiceId, token: sp.token, human: true };
  return null;
}

export function voiceIdForToken(room, token) {
  const seat = findSeatByToken(room, token);
  if (seat !== -1) return seat;
  const si = findSpectatorByToken(room, token);
  if (si !== -1) return room.spectators[si].voiceId;
  return -1;
}

export function joinRoom(room, name, token, preferredSeat = null, now = Date.now()) {
  if (wasRemoved(room, token)) return { ok: false, error: "removed_by_host" };
  room.lastActivityAt = now;
  const cleanName = sanitizeName(name);

  // Existing spectator reconnecting (e.g. via "回到房间").
  const existingSpec = findSpectatorByToken(room, token);
  if (existingSpec !== -1) {
    const sp = room.spectators[existingSpec];
    sp.connected = true;
    sp.disconnectedAt = null;
    return { ok: true, spectator: true, spectatorId: sp.id, token: sp.token, reconnected: true };
  }

  // Existing player reconnecting. Preserve the reserved nickname and seat.
  const existing = findSeatByToken(room, token);
  if (existing !== -1) {
    const s = room.seats[existing];
    s.connected = true;
    s.disconnectedAt = null;
    s.botTakeover = false;
    emitEvent(room, { type: "player_reconnected", seat: existing, name: s.name });
    return { ok: true, seat: existing, token: s.token, reconnected: true };
  }

  // Another browser may have no token. Only an offline seat can be reclaimed,
  // and only by entering its nickname within the same room.
  if (cleanName) {
    const matches = room.seats.filter((s) => s.type === "human" && sameNickname(s.name, cleanName));
    if (matches.length) {
      const offline = matches
        .filter((s) => !s.connected)
        .sort((a, b) => Number(b.token === room.hostToken) - Number(a.token === room.hostToken));
      if (!offline.length) return { ok: false, error: "nickname_online" };
      const s = offline[0];
      s.connected = true;
      s.disconnectedAt = null;
      s.botTakeover = false;
      emitEvent(room, { type: "player_reconnected", seat: s.seat, name: s.name });
      return { ok: true, seat: s.seat, token: s.token, reconnected: true, reclaimed: true };
    }
  }

  if (room.status !== "lobby") {
    return { ok: false, error: "game_already_started" };
  }

  let target = -1;
  if (
    Number.isInteger(preferredSeat) &&
    preferredSeat >= 0 &&
    preferredSeat < room.seats.length &&
    room.seats[preferredSeat].type === "empty"
  ) {
    target = preferredSeat;
  } else {
    target = room.seats.findIndex((s) => s.type === "empty");
  }
  if (target === -1) {
    return { ok: false, error: "room_full" };
  }

  const assignedName = cleanName || `玩家${target + 1}`;
  room.seats[target] = {
    seat: target,
    type: "human",
    name: assignedName,
    token,
    playerId: crypto.randomUUID(),
    connected: true,
    disconnectedAt: null,
    botTakeover: false,
  };
  emitEvent(room, { type: "player_joined", seat: target, name: assignedName });
  return { ok: true, seat: target, token, reconnected: false };
}

export function markConnected(room, token, now = Date.now()) {
  const seat = findSeatByToken(room, token);
  if (seat === -1) return -1;
  room.lastActivityAt = now;
  const s = room.seats[seat];
  const wasDisconnected = !s.connected && s.disconnectedAt != null;
  s.connected = true;
  s.disconnectedAt = null;
  s.botTakeover = false;
  if (wasDisconnected) {
    emitEvent(room, { type: "player_reconnected", seat, name: s.name });
  }
  return seat;
}

export function markDisconnected(room, seat, now = Date.now()) {
  if (seat < 0 || seat >= room.seats.length) return;
  const s = room.seats[seat];
  if (!s || s.type !== "human") return;
  s.connected = false;
  s.disconnectedAt = now;
  s.voiceJoined = false;
  s.voiceMuted = false;
  room.lastActivityAt = now;
  emitEvent(room, { type: "player_disconnected", seat, name: s.name });
}

export function pickSeat(room, token, targetSeat, now = Date.now()) {
  if (room.status !== "lobby") return { ok: false, error: "wrong_phase" };
  const fromSeat = findSeatByToken(room, token);
  if (fromSeat === -1) return { ok: false, error: "not_in_room" };
  if (!Number.isInteger(targetSeat) || targetSeat < 0 || targetSeat >= room.seats.length) {
    return { ok: false, error: "invalid_seat" };
  }
  if (fromSeat === targetSeat) return { ok: true, seat: fromSeat };
  const dest = room.seats[targetSeat];
  if (dest.type !== "empty") return { ok: false, error: "seat_taken" };

  const player = room.seats[fromSeat];
  room.seats[targetSeat] = { ...player, seat: targetSeat };
  room.seats[fromSeat] = {
    seat: fromSeat,
    type: "empty",
    name: "",
    token: null,
    connected: false,
    disconnectedAt: null,
    botTakeover: false,
  };
  room.lastActivityAt = now;
  emitEvent(room, { type: "seat_changed", fromSeat, toSeat: targetSeat, name: player.name });
  return { ok: true, seat: targetSeat };
}

export function toggleSeatBot(room, token, targetSeat, now = Date.now()) {
  if (token !== room.hostToken) return { ok: false, error: "host_only" };
  if (room.status !== "lobby") return { ok: false, error: "wrong_phase" };
  if (!Number.isInteger(targetSeat) || targetSeat < 0 || targetSeat >= room.seats.length) {
    return { ok: false, error: "invalid_seat" };
  }
  const s = room.seats[targetSeat];
  if (s.type === "human") return { ok: false, error: "seat_has_human" };
  if (s.type === "empty") {
    room.seats[targetSeat] = {
      seat: targetSeat,
      type: "bot",
      name: SEAT_BOT_NAMES[targetSeat],
      token: null,
      connected: true,
      disconnectedAt: null,
      botTakeover: false,
    };
  } else {
    room.seats[targetSeat] = {
      seat: targetSeat,
      type: "empty",
      name: "",
      token: null,
      connected: false,
      disconnectedAt: null,
      botTakeover: false,
    };
  }
  room.lastActivityAt = now;
  return { ok: true };
}

export function fillEmptyWithBots(room, token, now = Date.now()) {
  if (token !== room.hostToken) return { ok: false, error: "host_only" };
  if (room.status !== "lobby") return { ok: false, error: "wrong_phase" };
  for (let i = 0; i < room.seats.length; i++) {
    if (room.seats[i].type === "empty") {
      room.seats[i] = {
        seat: i,
        type: "bot",
        name: SEAT_BOT_NAMES[i],
        token: null,
        connected: true,
        disconnectedAt: null,
        botTakeover: false,
      };
    }
  }
  room.lastActivityAt = now;
  emitEvent(room, { type: "bots_filled" });
  return { ok: true };
}

export function updateSettings(room, token, patch, now = Date.now()) {
  if (token !== room.hostToken) return { ok: false, error: "host_only" };
  if (typeof patch.allowThrows === "boolean") {
    room.settings.allowThrows = patch.allowThrows;
    if (room.match) room.match.settings.allowThrows = patch.allowThrows;
  }
  if (typeof patch.spectatorsCanTalk === "boolean") {
    room.settings.spectatorsCanTalk = patch.spectatorsCanTalk;
  }
  if (["slow", "medium", "fast"].includes(patch.dealSpeed)) {
    room.settings.dealSpeed = patch.dealSpeed;
    if (room.match) room.match.settings.dealSpeed = patch.dealSpeed;
  }
  if (["easy", "normal", "hard"].includes(patch.difficulty)) {
    room.settings.difficulty = patch.difficulty;
    if (room.match) room.match.settings.difficulty = patch.difficulty;
  }
  if ((patch.numPlayers === 4 || patch.numPlayers === 6) && patch.numPlayers !== room.seats.length) {
    if (room.status !== "lobby") return { ok: false, error: "not_in_lobby" };
    if (patch.numPlayers === 6) {
      for (let s = room.seats.length; s < 6; s++) {
        room.seats.push({
          seat: s,
          type: "empty",
          name: "",
          token: null,
          connected: false,
          disconnectedAt: null,
          botTakeover: false,
        });
      }
      room.settings.numPlayers = 6;
    } else {
      const hasExtraHuman = room.seats.slice(4).some((s) => s.type === "human");
      if (hasExtraHuman) return { ok: false, error: "extra_seats_occupied" };
      room.seats = room.seats.slice(0, 4);
      room.settings.numPlayers = 4;
    }
    emitEvent(room, { type: "mode_changed", numPlayers: room.settings.numPlayers });
  }
  room.lastActivityAt = now;
  return { ok: true };
}

export function setBotTakeover(room, token, targetSeat, enabled, now = Date.now()) {
  const host = room.seats.find((s) => s.type === "human" && s.token === room.hostToken);
  const actor = findSeatByToken(room, token);
  if (!Number.isInteger(targetSeat) || targetSeat < 0 || targetSeat >= room.seats.length) {
    return { ok: false, error: "invalid_seat" };
  }
  const s = room.seats[targetSeat];
  if (s.type !== "human") return { ok: false, error: "not_human" };

  if (token !== room.hostToken) {
    // While the host is away, other players may let a bot cover offline seats.
    // This does not transfer the host role.
    const delegated = actor !== -1 && room.status === "playing" && host && !host.connected &&
      actor !== targetSeat && !s.connected;
    if (!delegated) return { ok: false, error: "host_only" };
  } else if (s.token === room.hostToken) {
    return { ok: false, error: "cannot_takeover_host" };
  }
  s.botTakeover = !!enabled;
  room.lastActivityAt = now;
  emitEvent(room, { type: "bot_takeover", seat: targetSeat, enabled: s.botTakeover, name: s.name });
  scheduleIfBotTurn(room, now);
  return { ok: true };
}

export function kickPlayer(room, token, targetSeat, now = Date.now(), expected = {}) {
  if (token !== room.hostToken) return { ok: false, error: "host_only" };
  if (!Number.isInteger(targetSeat) || targetSeat < 0 || targetSeat >= room.seats.length) {
    return { ok: false, error: "invalid_seat" };
  }
  const s = room.seats[targetSeat];
  if (s.type !== "human") return { ok: false, error: "not_human" };
  if (s.token === room.hostToken) return { ok: false, error: "cannot_kick_self" };
  if ((expected.name !== undefined && expected.name !== s.name) ||
      (expected.status !== undefined && expected.status !== room.status) ||
      (expected.playerId !== undefined && expected.playerId !== s.playerId)) {
    return { ok: false, error: "seat_changed" };
  }

  const removedToken = s.token;
  room.removedPlayers = [...(room.removedPlayers || []), {
    token: removedToken, name: s.name, seat: targetSeat, removedAt: now,
  }];
  room.seats[targetSeat] = room.status === "lobby"
    ? { seat: targetSeat, type: "empty", name: "", token: null, connected: false, disconnectedAt: null, botTakeover: false }
    : { seat: targetSeat, type: "bot", name: SEAT_BOT_NAMES[targetSeat], token: null, connected: true, disconnectedAt: null, botTakeover: false };
  room.lastActivityAt = now;

  const t = room.timers;
  if (room.status === "playing" && room.match) {
    if (room.match.phase === "dealing" && t.declarePauseUntil != null && t.declarePauseBy === targetSeat) {
      t.declarePauseUntil = null;
      t.declarePauseBy = null;
      t.nextDealAt = now + 150;
    } else if (room.match.phase === "declare_wait" && !anyConnectedHumanCanDeclare(room, t.declarePassedSeats)) {
      finalizeDeclarePhase(room, now);
    } else if (t.trickPauseUntil != null) {
      const active = room.seats.filter((p) => p.type === "human" && p.connected && !p.botTakeover);
      if (t.trickContinueSeats.length > 0 && active.every((p) => t.trickContinueSeats.includes(p.seat))) {
        clearTrickPause(room, now);
      }
    }
    scheduleIfBotTurn(room, now);
  }
  emitEvent(room, { type: "player_kicked", seat: targetSeat, name: s.name });
  return { ok: true, removedToken, seat: targetSeat };
}

export function startGame(room, token, now = Date.now(), rng = Math.random) {
  if (token !== room.hostToken) return { ok: false, error: "host_only" };
  // Auto-fill any empty seats with bots so 1-3 humans can start immediately
  for (let i = 0; i < room.seats.length; i++) {
    if (room.seats[i].type === "empty") {
      room.seats[i] = {
        seat: i,
        type: "bot",
        name: SEAT_BOT_NAMES[i],
        token: null,
        connected: true,
        disconnectedAt: null,
        botTakeover: false,
      };
    }
  }
  room.status = "playing";
  room.match = createMatchState({
    numPlayers: room.seats.length,
    difficulty: room.settings.difficulty,
    dealSpeed: room.settings.dealSpeed,
    allowThrows: room.settings.allowThrows,
  });
  beginHand(room, now, rng);
  return { ok: true };
}

export function startNextHand(room, token, now = Date.now(), rng = Math.random) {
  if (!room.match) return { ok: false, error: "no_match" };
  if (room.match.phase !== "hand_summary" && room.match.phase !== "match_over") {
    return { ok: false, error: "wrong_phase" };
  }
  if (findSeatByToken(room, token) === -1) return { ok: false, error: "not_in_room" };
  if (room.match.phase === "match_over") {
    room.match = createMatchState({
      numPlayers: room.seats.length,
      difficulty: room.settings.difficulty,
      dealSpeed: room.settings.dealSpeed,
      allowThrows: room.settings.allowThrows,
    });
  }
  beginHand(room, now, rng);
  return { ok: true };
}

export function returnToLobby(room, token, now = Date.now()) {
  if (token !== room.hostToken) return { ok: false, error: "host_only" };
  room.status = "lobby";
  room.match = null;
  resetTimers(room);
  room.lastActivityAt = now;
  emitEvent(room, { type: "returned_to_lobby" });
  return { ok: true };
}

function resetTimers(room) {
  room.timers = {
    nextDealAt: null,
    declarePauseUntil: null,
    declarePauseBy: null,
    declarePassedSeats: [],
    trickPauseUntil: null,
    trickContinueSeats: [],
    botActionAt: null,
  };
}

function beginHand(room, now, rng) {
  room.match = startNewHand(room.match, rng);
  room.match.hand.seenDeclKeys = [[], [], [], []];
  resetTimers(room);
  room.timers.nextDealAt = now + 300;
  room.lastActivityAt = now;
  emitEvent(room, { type: "hand_started", roundNumber: room.match.roundNumber });
}

export function handlePauseDeclare(room, token, now = Date.now()) {
  const seat = findSeatByToken(room, token);
  if (seat === -1) return { ok: false, error: "not_in_room" };
  if (!room.match || (room.match.phase !== "dealing" && room.match.phase !== "declare_wait")) {
    return { ok: false, error: "wrong_phase" };
  }
  const h = room.match.hand;
  const options = getAvailableDeclarations(h.hands[seat], h.levelRank, h.declaration, seat);
  room.lastActivityAt = now;
  if (options.length === 0) {
    return { ok: true, hasOptions: false };
  }
  room.timers.declarePauseUntil = now + DECLARE_MANUAL_PAUSE_MS;
  room.timers.declarePauseBy = seat;
  room.timers.nextDealAt = null;
  return { ok: true, hasOptions: true, options };
}

export function handleDeclare(room, token, suit, strength, now = Date.now()) {
  const seat = findSeatByToken(room, token);
  if (seat === -1) return { ok: false, error: "not_in_room" };
  if (!room.match || (room.match.phase !== "dealing" && room.match.phase !== "declare_wait")) {
    return { ok: false, error: "wrong_phase" };
  }
  const res = applyDeclaration(room.match, { seat, suit, strength });
  if (!res.ok) return { ok: false, error: res.reason };

  room.lastActivityAt = now;
  emitEvent(room, {
    type: "declaration",
    seat,
    name: room.seats[seat].name,
    declaration: res.declaration,
  });

  if (room.match.phase === "dealing") {
    room.timers.declarePauseUntil = null;
    room.timers.declarePauseBy = null;
    room.timers.nextDealAt = now + 250;
  } else {
    // In declare_wait, give others a short window to overcall if they can
    room.timers.declarePassedSeats = [seat];
    const othersCanOvercall = anyConnectedHumanCanDeclare(room, room.timers.declarePassedSeats);
    if (othersCanOvercall) {
      room.timers.declarePauseUntil = now + 5000;
      room.timers.declarePauseBy = -1;
    } else {
      finalizeDeclarePhase(room, now);
    }
  }
  return { ok: true, declaration: res.declaration };
}

export function handlePassDeclare(room, token, now = Date.now()) {
  const seat = findSeatByToken(room, token);
  if (seat === -1) return { ok: false, error: "not_in_room" };
  if (!room.match || (room.match.phase !== "dealing" && room.match.phase !== "declare_wait")) {
    return { ok: false, error: "wrong_phase" };
  }
  const h = room.match.hand;
  // Mark current options as seen so auto-pause doesn't immediately re-trigger for the same cards
  const opts = getAvailableDeclarations(h.hands[seat], h.levelRank, h.declaration, seat);
  const seen = h.seenDeclKeys[seat] || (h.seenDeclKeys[seat] = []);
  for (const o of opts) {
    const k = declKey(o);
    if (!seen.includes(k)) seen.push(k);
  }
  room.lastActivityAt = now;

  if (room.match.phase === "dealing") {
    if (room.timers.declarePauseBy === seat) {
      room.timers.declarePauseUntil = null;
      room.timers.declarePauseBy = null;
      room.timers.nextDealAt = now + 150;
    }
  } else if (room.match.phase === "declare_wait") {
    if (!room.timers.declarePassedSeats.includes(seat)) {
      room.timers.declarePassedSeats.push(seat);
    }
    if (!anyConnectedHumanCanDeclare(room, room.timers.declarePassedSeats)) {
      finalizeDeclarePhase(room, now);
    }
  }
  return { ok: true };
}

function anyConnectedHumanCanDeclare(room, passedSeats = []) {
  const h = room.match?.hand;
  if (!h) return false;
  for (let i = 0; i < room.seats.length; i++) {
    const s = room.seats[i];
    if (s.type === "human" && s.connected && !s.botTakeover && !passedSeats.includes(i)) {
      const opts = getAvailableDeclarations(h.hands[i], h.levelRank, h.declaration, i);
      if (opts.length > 0) return true;
    }
  }
  return false;
}

function finalizeDeclarePhase(room, now, rng = Math.random) {
  const h = room.match.hand;
  // Let bot-controlled seats make a final declaration if they want
  for (let i = 0; i < room.seats.length; i++) {
    if (isBotControlled(room, i)) {
      const choice = chooseDeclaration(room.match, i, room.settings.difficulty, rng);
      if (choice) {
        const res = applyDeclaration(room.match, choice);
        if (res.ok) {
          emitEvent(room, {
            type: "declaration",
            seat: i,
            name: room.seats[i].name,
            declaration: res.declaration,
          });
        }
      }
    }
  }
  finalizeDeclarationAndGiveKitty(room.match);
  room.timers.nextDealAt = null;
  room.timers.declarePauseUntil = null;
  room.timers.declarePauseBy = null;
  room.timers.declarePassedSeats = [];
  emitEvent(room, {
    type: "kitty_given",
    dealer: h.dealer,
    trumpSuit: h.trumpSuit,
    fallback: !!h.fallbackFlip,
  });
  scheduleIfBotTurn(room, now);
}

export function handleBury(room, token, cardIds, now = Date.now()) {
  const seat = findSeatByToken(room, token);
  if (seat === -1) return { ok: false, error: "not_in_room" };
  if (!room.match || room.match.phase !== "bury") {
    return { ok: false, error: "wrong_phase" };
  }
  const h = room.match.hand;
  if (h.dealer !== seat) return { ok: false, error: "not_dealer" };
  const kittySize = room.match.kittySize || (room.seats.length === 6 ? 6 : 8);
  if (!Array.isArray(cardIds) || cardIds.length !== kittySize) {
    return { ok: false, error: "must_bury_8" };
  }
  const hand = h.hands[seat];
  const cards = cardIds.map((id) => hand.find((c) => c.id === id)).filter(Boolean);
  if (cards.length !== kittySize) return { ok: false, error: "card_not_in_hand" };

  const res = applyKittyBurial(room.match, cards);
  if (!res.ok) return { ok: false, error: res.reason };

  room.lastActivityAt = now;
  emitEvent(room, { type: "kitty_buried", dealer: seat });
  scheduleIfBotTurn(room, now);
  return { ok: true };
}

export function handlePlay(room, token, cardIds, now = Date.now()) {
  const seat = findSeatByToken(room, token);
  if (seat === -1) return { ok: false, error: "not_in_room" };
  if (!room.match || room.match.phase !== "playing") {
    return { ok: false, error: "wrong_phase" };
  }
  if (room.timers.trickPauseUntil != null) {
    return { ok: false, error: "trick_paused" };
  }
  const h = room.match.hand;
  if (h.currentTurn !== seat) {
    return { ok: false, error: "err_not_your_turn" };
  }
  if (!Array.isArray(cardIds) || cardIds.length === 0) {
    return { ok: false, error: "err_select_cards" };
  }
  const hand = h.hands[seat];
  const cards = cardIds.map((id) => hand.find((c) => c.id === id)).filter(Boolean);
  if (cards.length !== cardIds.length) {
    return { ok: false, error: "card_not_in_hand" };
  }

  return performPlay(room, seat, cards, now);
}

function performPlay(room, seat, cards, now) {
  const res = executePlay(room.match, seat, cards);
  if (!res.ok) {
    return { ok: false, error: res.reasonKey, reasonParams: res.reasonParams };
  }
  room.lastActivityAt = now;
  room.timers.botActionAt = null;

  emitEvent(room, {
    type: "play",
    seat,
    name: room.seats[seat].name,
    cards: res.playEntry.cards,
    throwFailed: res.throwFailed,
    trickComplete: res.trickComplete,
    completedTrick: res.completedTrick || null,
    handComplete: res.handComplete,
    outcome: res.outcome || null,
  });

  if (res.handComplete) {
    resetTimers(room);
  } else if (res.trickComplete) {
    room.timers.trickPauseUntil = now + TRICK_PAUSE_MS;
    room.timers.trickContinueSeats = [];
    // Use the between-trick pause to prepare a Hard bot's next lead.
    if (room.settings.difficulty === "hard" && isBotControlled(room, room.match.hand.currentTurn)) {
      room.timers.botActionAt = now + BOT_SLICE_DELAY_MS;
      room.timers.botCommitAt = room.timers.trickPauseUntil + BOT_ACTION_DELAY_MS;
    }
  } else {
    scheduleIfBotTurn(room, now);
  }
  return { ok: true, result: res };
}

export function handleContinueTrick(room, token, now = Date.now()) {
  const seat = findSeatByToken(room, token);
  if (seat === -1) return { ok: false, error: "not_in_room" };
  if (room.timers.trickPauseUntil == null) return { ok: true };
  room.lastActivityAt = now;
  if (!room.timers.trickContinueSeats.includes(seat)) {
    room.timers.trickContinueSeats.push(seat);
  }
  // Advance as soon as all connected humans (not under bot takeover) have clicked continue
  const activeHumans = room.seats
    .filter((s) => s.type === "human" && s.connected && !s.botTakeover)
    .map((s) => s.seat);
  if (activeHumans.every((s) => room.timers.trickContinueSeats.includes(s))) {
    clearTrickPause(room, now);
  }
  return { ok: true };
}

function clearTrickPause(room, now) {
  room.timers.trickPauseUntil = null;
  room.timers.trickContinueSeats = [];
  scheduleIfBotTurn(room, now);
}

function scheduleIfBotTurn(room, now) {
  if (!room.match) return;
  let scheduled = false;
  if (room.match.phase === "bury") {
    scheduled = isBotControlled(room, room.match.hand.dealer);
  } else if (room.match.phase === "playing" && room.timers.trickPauseUntil == null) {
    scheduled = isBotControlled(room, room.match.hand.currentTurn);
  }
  if (scheduled) {
    if (room.settings.difficulty === "hard") {
      // Compute during the normal thinking delay, but don't reveal the move earlier.
      const h = room.match.hand;
      const forced = room.match.phase === "playing" && h.currentTrick.length > 0 &&
        h.hands[h.currentTurn].length === h.currentTrick[0].cards.length;
      const prepared = pendingHardSearches.get(room);
      const m = room.match;
      const preparedKey = "play:" + h.roundNumber + ":" + h.playedTricks.length + ":" + h.currentTrick.length + ":" + h.currentTurn + ":" + (m.settings?.allowThrows !== false);
      const ready = room.match.phase === "playing" && prepared && prepared.match === m &&
        prepared.key === preparedKey && prepared.stage === 3;
      room.timers.botActionAt = now + (forced || ready ? BOT_ACTION_DELAY_MS : BOT_SLICE_DELAY_MS);
      room.timers.botCommitAt = now + BOT_ACTION_DELAY_MS;
    } else {
      room.timers.botActionAt = now + BOT_ACTION_DELAY_MS;
      delete room.timers.botCommitAt;
    }
  }
}

/**
 * Advance timed events (dealing rounds, declare pauses, trick pauses, bot actions).
 * Returns { changed: boolean, expired: boolean }.
 */
// Warm the search code in small deterministic chunks during the otherwise
// inexpensive dealing alarms. This synthetic game never affects the real room.
let warmupIterator = null;
let warmupDone = false;

function* warmupHardBot() {
  let seed = 1234567;
  const rng = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (const n of [4, 6]) {
    const m = startNewHand(createMatchState({ numPlayers: n, difficulty: "hard" }), rng);
    while (m.hand.dealIndex < m.dealTotal) {
      for (let i = 0; i < 4 * n && m.hand.dealIndex < m.dealTotal; i++) dealOneCard(m);
      if (m.hand.dealIndex % (16 * n) === 0) yield;
    }
    finalizeDeclarationAndGiveKitty(m);
    yield;
    const dealer = m.hand.dealer;
    const baseBurial = chooseKittyBurialHeuristic(m, dealer, "hard");
    yield;
    const burial = createBurialSearch(m, dealer, baseBurial, rng, {
      maxSamples: 1, maxCandidates: 2, burialHorizon: 2,
    });
    yield;
    while (!burial.done) {
      stepSearchWork(burial, 16);
      yield;
    }
    applyKittyBurial(m, finishSearch(burial));
    yield;
    for (let turn = 0; turn < 3 && m.phase === "playing"; turn++) {
      const seat = m.hand.currentTurn;
      const base = choosePlayHeuristic(m, seat, "hard", rng);
      yield;
      const search = createPlaySearch(m, seat, base, rng, { maxSamples: 1, maxCandidates: 3 });
      yield;
      while (!search.done) {
        stepSearchWork(search, 16);
        yield;
      }
      executePlay(m, seat, finishSearch(search));
    }
  }
}

export function tickRoom(room, now = Date.now(), rng = Math.random) {
  if (now - room.lastActivityAt >= ROOM_IDLE_TTL_MS) {
    return { changed: false, expired: true };
  }
  if (!room.match) return { changed: false, expired: false };

  let changed = false;
  const t = room.timers;

  // 1. Dealing / declare_wait
  if (room.match.phase === "dealing") {
    if (t.declarePauseUntil != null && now >= t.declarePauseUntil) {
      t.declarePauseUntil = null;
      t.declarePauseBy = null;
      t.nextDealAt = now;
      changed = true;
    }
    if (t.declarePauseUntil == null && t.nextDealAt != null && now >= t.nextDealAt) {
      const h = room.match.hand;
      const nPlayers = room.seats.length;
      const dealTotal = room.match.dealTotal || (nPlayers === 6 ? 156 : 100);
      // Deal one full round (one card per seat)
      for (let k = 0; k < nPlayers && h.dealIndex < dealTotal; k++) {
        const { seat } = dealOneCard(room.match);
        // Bot declaration check during deal
        if (h.dealIndex < dealTotal && isBotControlled(room, seat)) {
          const choice = chooseDeclaration(room.match, seat, room.settings.difficulty, rng);
          if (choice) {
            const res = applyDeclaration(room.match, choice);
            if (res.ok) {
              emitEvent(room, {
                type: "declaration",
                seat,
                name: room.seats[seat].name,
                declaration: res.declaration,
              });
            }
          }
        }
      }
      changed = true;

      if (room.match.phase === "dealing" && room.settings.difficulty === "hard" && !warmupDone) {
        try {
          warmupIterator ??= warmupHardBot();
          if (warmupIterator.next().done) {
            warmupDone = true;
            warmupIterator = null;
          }
        } catch {
          warmupDone = true;
          warmupIterator = null;
        }
      }

      if (room.match.phase === "declare_wait") {
        // Finished dealing all cards
        t.nextDealAt = null;
        t.declarePassedSeats = [];
        if (anyConnectedHumanCanDeclare(room, [])) {
          t.declarePauseUntil = now + DECLARE_FINAL_WAIT_MS;
          t.declarePauseBy = -1;
        } else {
          finalizeDeclarePhase(room, now, rng);
        }
      } else {
        // Check if any connected human just received a NEW declaration option
        let pausedSeat = null;
        for (let i = 0; i < room.seats.length; i++) {
          const s = room.seats[i];
          if (s.type === "human" && s.connected && !s.botTakeover) {
            const opts = getAvailableDeclarations(h.hands[i], h.levelRank, h.declaration, i);
            const seen = h.seenDeclKeys[i] || (h.seenDeclKeys[i] = []);
            const hasNew = opts.some((o) => !seen.includes(declKey(o)));
            if (hasNew) {
              for (const o of opts) {
                const k = declKey(o);
                if (!seen.includes(k)) seen.push(k);
              }
              if (pausedSeat == null) pausedSeat = i;
            }
          }
        }
        if (pausedSeat != null) {
          t.declarePauseUntil = now + DECLARE_AUTO_PAUSE_MS;
          t.declarePauseBy = pausedSeat;
          t.nextDealAt = null;
        } else {
          const delay = DEAL_ROUND_DELAYS[room.settings.dealSpeed] || DEAL_ROUND_DELAYS.medium;
          t.nextDealAt = now + delay;
        }
      }
    }
  } else if (room.match.phase === "declare_wait") {
    if (t.declarePauseUntil != null && now >= t.declarePauseUntil) {
      finalizeDeclarePhase(room, now, rng);
      changed = true;
    }
  } else if (room.match.phase === "bury") {
    if (t.botActionAt != null && now >= t.botActionAt) {
      t.botActionAt = null;
      const dealer = room.match.hand.dealer;
      if (isBotControlled(room, dealer)) {
        let buried;
        if (room.settings.difficulty === "hard") {
          const result = advanceHardBot(room, dealer, true, now, rng);
          if (result.pending) return { changed: false, expired: false };
          buried = result.cards;
        } else {
          buried = chooseKittyBurial(room.match, dealer, room.settings.difficulty, rng);
        }
        applyKittyBurial(room.match, buried);
        emitEvent(room, { type: "kitty_buried", dealer });
        scheduleIfBotTurn(room, now);
        changed = true;
      }
    }
  } else if (room.match.phase === "playing") {
    if (t.trickPauseUntil != null && now >= t.trickPauseUntil) {
      clearTrickPause(room, now);
      changed = true;
    } else if (t.trickPauseUntil != null && t.botActionAt != null && now >= t.botActionAt) {
      t.botActionAt = null;
      const turn = room.match.hand.currentTurn;
      if (room.settings.difficulty === "hard" && isBotControlled(room, turn)) {
        advanceHardBot(room, turn, false, now, rng);
      }
    } else if (t.trickPauseUntil == null && t.botActionAt != null && now >= t.botActionAt) {
      t.botActionAt = null;
      const turn = room.match.hand.currentTurn;
      if (isBotControlled(room, turn)) {
        let cards;
        if (room.settings.difficulty === "hard") {
          const result = advanceHardBot(room, turn, false, now, rng);
          if (result.pending) return { changed: false, expired: false };
          cards = result.cards;
        } else {
          cards = choosePlay(room.match, turn, room.settings.difficulty, rng);
        }
        performPlay(room, turn, cards, now);
        changed = true;
      }
    }
  }

  return { changed, expired: false };
}

let diagnostic = null;
let diagnosticsEnabled = false;
export function setBotDiagnostics(enabled) {
  diagnosticsEnabled = enabled;
  diagnostic = null;
}
export function getLastBotDiagnostic() {
  return diagnostic;
}

function advanceHardBot(room, seat, burying, now, rng) {
  const t = room.timers;
  const m = room.match;
  const h = m.hand;
  const key = (burying ? "bury" : "play") + ":" + h.roundNumber + ":" + h.playedTricks.length + ":" + h.currentTrick.length + ":" + seat + ":" + (m.settings?.allowThrows !== false);
  let entry = pendingHardSearches.get(room);
  if (!entry || entry.key !== key || entry.match !== m) {
    entry = { key, match: m, stage: 0, slices: 0, base: null, search: null, cards: null };
    pendingHardSearches.set(room, entry);
  }
  if (diagnosticsEnabled) {
    diagnostic = { phase: burying ? "bury" : "play", stage: entry.stage, cards: h.hands[seat].length, players: h.hands.length };
  }
  try {
    if (entry.stage === 3) {
      if (t.trickPauseUntil != null) {
        t.botActionAt = null;
        return { pending: true };
      }
      if (t.botCommitAt != null && now < t.botCommitAt) {
        t.botActionAt = t.botCommitAt;
        return { pending: true };
      }
      pendingHardSearches.delete(room);
      delete t.botCommitAt;
      return { pending: false, cards: entry.cards };
    }

    if (!burying && entry.stage === 0 && h.currentTrick.length > 0 &&
        h.hands[seat].length === h.currentTrick[0].cards.length &&
        (t.botCommitAt == null || now >= t.botCommitAt)) {
      pendingHardSearches.delete(room);
      delete t.botCommitAt;
      return { pending: false, cards: h.hands[seat].slice() };
    }
    workerSearchAlarms++;
    entry.slices++;
    const budget = workerSearchAlarms <= 8
      ? 32
      : workerSearchAlarms <= 32
        ? 80
        : WORKER_STEP_UNITS;
    if (entry.stage === 0 && !burying && h.currentTrick.length > 0 &&
        h.hands[seat].length === h.currentTrick[0].cards.length) {
      entry.base = h.hands[seat].slice();
      entry.cards = entry.base;
      entry.stage = 3;
    } else if (entry.stage === 0) {
      entry.base = burying
        ? chooseKittyBurialHeuristic(m, seat, "hard")
        : choosePlayHeuristic(m, seat, "hard", rng);
      entry.stage = 1;
      // Once warm, smaller late-game positions can initialize candidates in the same alarm.
      if (!burying && workerSearchAlarms > 32 && h.hands[seat].length <= 12) {
        entry.search = createPlaySearch(m, seat, entry.base, rng, getOnlineHardSearchOptions(m, false));
        entry.stage = entry.search.done ? 3 : 2;
      }
    } else if (entry.stage === 1) {
      const opts = getOnlineHardSearchOptions(m, burying);
      entry.search = burying
        ? createBurialSearch(m, seat, entry.base, rng, opts)
        : createPlaySearch(m, seat, entry.base, rng, opts);
      entry.stage = entry.search.done ? 3 : 2;
    } else {
      // Larger hands make sampling, simulation and evaluation more expensive.
      // Cloudflare measurements showed early-game steps cost several times more.
      const remaining = h.hands[seat].length;
      const six = h.hands.length === 6;
      let limit;
      if (burying) limit = six ? 24 : 32;
      else if (remaining > 16) limit = six ? 32 : 40;
      else if (remaining > 10) limit = six ? 48 : 60;
      else limit = six ? 72 : 88;
      const scaledBudget = Math.min(budget, limit);
      stepSearchWork(entry.search, scaledBudget);
      if (entry.search.done) entry.stage = 3;
    }

    if (entry.stage !== 3 && entry.slices >= BOT_MAX_SLICES) {
      entry.cards = entry.search ? finishSearch(entry.search) : entry.base;
      entry.stage = 3;
    }
    if (diagnosticsEnabled && diagnostic) {
      diagnostic.units = entry.search?.lastWorkUnits || 0;
      diagnostic.next = entry.stage;
    }
    if (entry.stage === 3) {
      if (!entry.cards) entry.cards = entry.search ? finishSearch(entry.search) : entry.base;
      t.botActionAt = t.trickPauseUntil != null
        ? null
        : Math.max(now + BOT_SLICE_DELAY_MS, t.botCommitAt || 0);
    } else {
      t.botActionAt = now + BOT_SLICE_DELAY_MS;
    }
    return { pending: true };
  } catch (err) {
    try {
      entry.cards = entry.base || (burying
        ? chooseKittyBurialHeuristic(m, seat, "hard")
        : choosePlayHeuristic(m, seat, "hard", rng));
      entry.stage = 3;
      t.botActionAt = Math.max(now + BOT_SLICE_DELAY_MS, t.botCommitAt || 0);
      return { pending: true };
    } catch {
      pendingHardSearches.delete(room);
      throw err;
    }
  }
}

/**
 * Compute the next alarm timestamp (in ms) for the Durable Object.
 */
export function getNextAlarmAt(room) {
  const candidates = [room.lastActivityAt + ROOM_IDLE_TTL_MS];
  const t = room.timers;
  if (t.nextDealAt != null) candidates.push(t.nextDealAt);
  if (t.declarePauseUntil != null) candidates.push(t.declarePauseUntil);
  if (t.trickPauseUntil != null) candidates.push(t.trickPauseUntil);
  if (t.botActionAt != null) candidates.push(t.botActionAt);
  return Math.min(...candidates);
}

/**
 * Build a cheat-proof view of the room for a specific seat.
 * NEVER leaks other players' hands, dealDeck, or buried kitty during play.
 */
function spectatorListView(room) {
  return (room.spectators || []).map((s) => ({
    id: s.id,
    voiceId: s.voiceId,
    name: s.name,
    connected: !!s.connected,
    voiceJoined: !!s.voiceJoined,
    voiceMuted: !!s.voiceMuted,
    hostMuted: !!s.hostMuted,
    silenced: !!s.hostMuted || room.settings?.spectatorsCanTalk === false,
    isHost: s.token != null && s.token === room.hostToken,
  }));
}

/**
 * Spectator view: full public table state, but NEVER any player's hand,
 * never the buried kitty during play, and no declaration options.
 */
export function sanitizeStateForSpectator(room, spectatorIndex, now = Date.now()) {
  const base = sanitizeStateForSeat(room, -1, now);
  const sp = room.spectators[spectatorIndex];
  base.mySeat = -1;
  base.isSpectator = true;
  base.spectatorId = sp ? sp.id : null;
  base.myVoiceId = sp ? sp.voiceId : -1;
  base.isHost = !!sp && sp.token === room.hostToken;
  base.hostMutedMe = !!sp && (!!sp.hostMuted || room.settings?.spectatorsCanTalk === false);
  if (base.match && base.match.hand) {
    base.match.hand.myHand = [];
    base.match.hand.availableDeclarations = [];
    const phase = base.match.phase;
    if (phase !== "hand_summary" && phase !== "match_over") base.match.hand.kitty = null;
  }
  return base;
}

export function sanitizeStateForSeat(room, mySeat, now = Date.now()) {
  const seats = room.seats.map((s) => ({
    seat: s.seat,
    type: s.type,
    name: s.name,
    connected: s.connected,
    disconnectedAt: s.disconnectedAt,
    botTakeover: s.botTakeover,
    voiceJoined: !!s.voiceJoined,
    voiceMuted: !!s.voiceMuted,
    ...(s.playerId ? { playerId: s.playerId } : {}),
    isHost: s.token != null && s.token === room.hostToken,
  }));

  const isHost = mySeat >= 0 && room.seats[mySeat]?.token === room.hostToken;

  let matchView = null;
  if (room.match) {
    const m = room.match;
    const h = m.hand;
    const revealKitty = m.phase === "hand_summary" || m.phase === "match_over";
    const myHand = h && mySeat >= 0 ? h.hands[mySeat] : [];
    const availDecls =
      h && mySeat >= 0 && (m.phase === "dealing" || m.phase === "declare_wait")
        ? getAvailableDeclarations(myHand, h.levelRank, h.declaration, mySeat, m.numDecks || 2)
        : [];

    matchView = {
      numPlayers: m.numPlayers || room.seats.length,
      numDecks: m.numDecks || (room.seats.length === 6 ? 3 : 2),
      handSize: m.handSize || (room.seats.length === 6 ? 26 : 25),
      dealTotal: m.dealTotal || (room.seats.length === 6 ? 156 : 100),
      kittySize: m.kittySize || (room.seats.length === 6 ? 6 : 8),
      bankThreshold: m.bankThreshold || (room.seats.length === 6 ? 120 : 80),
      levelStep: m.levelStep || (room.seats.length === 6 ? 60 : 40),
      teamLevels: m.teamLevels,
      roundNumber: m.roundNumber,
      dealer: m.dealer,
      matchWinnerTeam: m.matchWinnerTeam,
      phase: m.phase,
      history: m.history.slice(-10),
      hand: h
        ? {
            roundNumber: h.roundNumber,
            levelIndex: h.levelIndex,
            levelRank: h.levelRank,
            dealer: h.dealer,
            trumpSuit: h.trumpSuit,
            declaration: h.declaration,
            declarationHistory: h.declarationHistory || [],
            fallbackFlip: h.fallbackFlip,
            dealIndex: h.dealIndex,
            myHand,
            handCounts: h.hands.map((cards) => cards.length),
            kittyCount: h.kitty.length,
            kitty: revealKitty ? h.kitty : null,
            defenderPoints: h.defenderPoints,
            currentLeader: h.currentLeader,
            currentTurn: h.currentTurn,
            currentTrick: h.currentTrick,
            lastTrick: h.lastTrick,
            trickNumber: h.trickNumber,
            outcome: h.outcome,
            availableDeclarations: availDecls,
          }
        : null,
    };
  }

  return {
    type: "state",
    serverNow: now,
    code: room.code,
    roomName: room.roomName || room.code,
    status: room.status,
    mySeat,
    isHost,
    settings: room.settings,
    seats,
    spectators: spectatorListView(room),
    maxSpectators: MAX_SPECTATORS,
    isSpectator: false,
    myVoiceId: mySeat,
    timers: {
      declarePauseRemainingMs:
        room.timers.declarePauseUntil != null
          ? Math.max(0, room.timers.declarePauseUntil - now)
          : 0,
      declarePauseBy: room.timers.declarePauseBy,
      declarePassed: mySeat >= 0 && room.timers.declarePassedSeats.includes(mySeat),
      trickPauseRemainingMs:
        room.timers.trickPauseUntil != null
          ? Math.max(0, room.timers.trickPauseUntil - now)
          : 0,
      trickContinued: mySeat >= 0 && room.timers.trickContinueSeats.includes(mySeat),
    },
    lastEvent: room.lastEvent,
    match: matchView,
  };
}


// ---------------------------------------------------------------------------
// Voice chat state & WebRTC signaling relay validation
// ---------------------------------------------------------------------------

export function setVoiceState(room, token, { joined, muted } = {}, now = Date.now()) {
  const si = findSpectatorByToken(room, token);
  if (si !== -1) {
    const sp = room.spectators[si];
    if (typeof joined === "boolean") {
      sp.voiceJoined = joined;
      if (!joined) sp.voiceMuted = false;
    }
    if (typeof muted === "boolean" && sp.voiceJoined) sp.voiceMuted = muted;
    room.lastActivityAt = now;
    return { ok: true, spectator: true, voiceJoined: !!sp.voiceJoined, voiceMuted: !!sp.voiceMuted };
  }
  const seat = findSeatByToken(room, token);
  if (seat === -1) return { ok: false, error: "not_in_room" };
  const s = room.seats[seat];
  if (!s || s.type !== "human") return { ok: false, error: "not_human" };

  if (typeof joined === "boolean") {
    s.voiceJoined = joined;
    if (!joined) s.voiceMuted = false;
  }
  if (typeof muted === "boolean" && s.voiceJoined) {
    s.voiceMuted = muted;
  }
  room.lastActivityAt = now;
  return { ok: true, seat, voiceJoined: !!s.voiceJoined, voiceMuted: !!s.voiceMuted };
}

const ALLOWED_VOICE_SIGNALS = new Set(["offer", "answer", "ice"]);

export function routeVoiceSignal(room, senderToken, { toSeat, signalType, payload } = {}) {
  const fromId = voiceIdForToken(room, senderToken);
  if (fromId === -1) return { ok: false, error: "not_in_room" };
  const sender = findVoiceMember(room, fromId);
  if (!sender || !sender.human || !sender.ref.connected || !sender.ref.voiceJoined) {
    return { ok: false, error: "voice_not_joined" };
  }
  if (!ALLOWED_VOICE_SIGNALS.has(signalType)) {
    return { ok: false, error: "invalid_signal_type" };
  }
  if (!Number.isInteger(toSeat) || toSeat === fromId) {
    return { ok: false, error: "invalid_target_seat" };
  }
  const target = findVoiceMember(room, toSeat);
  if (!target || !target.human || !target.ref.connected || !target.ref.voiceJoined || !target.token) {
    return { ok: false, error: "target_not_in_voice" };
  }
  // Server-enforced spectator silence: a silenced spectator's offers/answers/ICE are not relayed
  // to set up NEW connections from them... but they must still be able to LISTEN, so we allow
  // signaling and instead tell every peer to drop the spectator's incoming audio (silenced flag).
  return {
    ok: true,
    fromSeat: fromId,
    toSeat,
    targetToken: target.token,
    message: {
      type: "voice_signal",
      fromSeat: fromId,
      signalType,
      payload: payload ?? null,
    },
  };
}
