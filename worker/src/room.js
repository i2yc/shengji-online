// Cloudflare Durable Object (SQLite-backed) with WebSocket Hibernation API.
import { DurableObject } from "cloudflare:workers";
import { canonicalRoomCode, parseRoomName } from "../../src/roomNames.js";
import {
  createRoomState,
  ROOM_IDLE_TTL_MS,
  kickPlayer,
  wasRemoved,
  joinRoom,
  markConnected,
  markDisconnected,
  pickSeat,
  toggleSeatBot,
  fillEmptyWithBots,
  updateSettings,
  setBotTakeover,
  startGame,
  startNextHand,
  returnToLobby,
  handlePauseDeclare,
  handleDeclare,
  handlePassDeclare,
  handleBury,
  handlePlay,
  handleContinueTrick,
  tickRoom,
  getNextAlarmAt,
  setBotDiagnostics,
  getLastBotDiagnostic,
  sanitizeStateForSeat,
  findSeatByToken,
  setVoiceState,
  routeVoiceSignal,
  joinAsSpectator,
  findSpectatorByToken,
  isRoomMember,
  becomeSpectator,
  spectatorTakeSeat,
  kickSpectator,
  setSpectatorHostMute,
  sanitizeStateForSpectator,
} from "./roomLogic.js";

const MAX_MSG_BYTES = 16384;
const RATE_WINDOW_MS = 10_000;
const MAX_MSGS_PER_WINDOW = 40;
const MAX_VOICE_SIGNALS_PER_WINDOW = 160;
const DEFAULT_STUN_SERVERS = [
  { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:443"] },
];

export class ShengjiRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.room = null;
    this.rateBuckets = new Map();
    this.voiceRateBuckets = new Map();

    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS room_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          state_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      this.ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair("ping", "pong")
      );
      const rows = this.ctx.storage.sql
        .exec("SELECT state_json FROM room_state WHERE id = 1")
        .toArray();
      if (rows.length > 0) {
        try {
          this.room = JSON.parse(rows[0].state_json);
        } catch {
          this.room = null;
        }
      }
    });
  }

  saveRoom() {
    if (!this.room) return;
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "INSERT INTO room_state (id, state_json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at",
      JSON.stringify(this.room),
      now
    );
  }

  async scheduleAlarm() {
    if (!this.room) return;
    const nextAt = getNextAlarmAt(this.room);
    const minimumDelay = this.room.timers?.botCommitAt != null ? 25 : 50;
    await this.ctx.storage.setAlarm(Math.max(Date.now() + minimumDelay, nextAt));
  }

  broadcastState() {
    if (!this.room) return;
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment();
      if (!att || !att.token) continue;
      const seat = findSeatByToken(this.room, att.token);
      const specIdx = seat === -1 ? findSpectatorByToken(this.room, att.token) : -1;
      if (seat === -1 && specIdx === -1) continue;
      try {
        ws.send(JSON.stringify(
          seat === -1
            ? sanitizeStateForSpectator(this.room, specIdx, now)
            : sanitizeStateForSeat(this.room, seat, now)
        ));
      } catch {
        // Ignore broken sockets; webSocketClose will clean up
      }
    }
  }

  sendJson(ws, payload) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore
    }
  }

  checkVoiceRateLimit(token) {
    const now = Date.now();
    let bucket = this.voiceRateBuckets.get(token);
    if (!bucket || now - bucket.start > RATE_WINDOW_MS) {
      bucket = { start: now, count: 0 };
      this.voiceRateBuckets.set(token, bucket);
    }
    bucket.count += 1;
    return bucket.count <= MAX_VOICE_SIGNALS_PER_WINDOW;
  }

  async mintIceServers() {
    const keyId = this.env?.TURN_KEY_ID;
    const apiToken = this.env?.TURN_KEY_API_TOKEN;
    if (!keyId || !apiToken) {
      return { iceServers: DEFAULT_STUN_SERVERS, hasTurn: false };
    }
    try {
      const resp = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/generate-ice-servers`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ ttl: 3600 }),
        }
      );
      if (!resp.ok) {
        return { iceServers: DEFAULT_STUN_SERVERS, hasTurn: false };
      }
      const data = await resp.json().catch(() => ({}));
      if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
        const hasTurn = data.iceServers.some((s) =>
          (Array.isArray(s.urls) ? s.urls : [s.urls]).some((u) => String(u).startsWith("turn"))
        );
        return { iceServers: data.iceServers, hasTurn };
      }
    } catch {
      // Fall back to public Cloudflare STUN
    }
    return { iceServers: DEFAULT_STUN_SERVERS, hasTurn: false };
  }

  checkRateLimit(token) {
    const now = Date.now();
    let bucket = this.rateBuckets.get(token);
    if (!bucket || now - bucket.start > RATE_WINDOW_MS) {
      bucket = { start: now, count: 0 };
      this.rateBuckets.set(token, bucket);
    }
    bucket.count += 1;
    return bucket.count <= MAX_MSGS_PER_WINDOW;
  }

  async fetch(request) {
    const url = new URL(request.url);

    // Free expired rooms even if the cleanup alarm has not run yet.
    if (url.pathname !== "/create" && this.isExpired()) {
      this.cleanupRoom();
    }

    // 1. Create room
    if (request.method === "POST" && url.pathname.endsWith("/create")) {
      const body = await request.json().catch(() => ({}));
      const code = canonicalRoomCode(body.code || "");
      let roomName;
      if (body.roomName !== undefined) {
        const parsed = parseRoomName(body.roomName);
        if (!parsed.ok || parsed.code !== code) {
          return Response.json({ ok: false, error: "invalid_room_name" }, { status: 400 });
        }
        roomName = parsed.display;
      }
      if (this.isExpired()) this.cleanupRoom();
      if (this.room) {
        return Response.json({ ok: false, error: "room_exists" }, { status: 409 });
      }
      const hostToken = crypto.randomUUID();
      this.room = createRoomState(code, body.name || "房主", hostToken, Date.now(), body.numPlayers === 6 ? 6 : 4);
      if (roomName !== undefined) this.room.roomName = roomName;
      this.saveRoom();
      await this.scheduleAlarm();
      return Response.json({ ok: true, code, ...(roomName !== undefined ? { roomName } : {}), seat: 0, token: hostToken });
    }

    // 2. Room info (lightweight check before join)
    if (request.method === "GET" && url.pathname.endsWith("/info")) {
      if (!this.room) {
        return Response.json({ ok: false, error: "room_not_found" }, { status: 404 });
      }
      return Response.json({
        ok: true,
        code: this.room.code,
        roomName: this.room.roomName || this.room.code,
        status: this.room.status,
        numPlayers: this.room.seats.length,
        seats: this.room.seats.map((s) => ({
          seat: s.seat,
          type: s.type,
          name: s.name,
          connected: s.connected,
        })),
      });
    }

    // 3. Join room (HTTP, returns player token)
    if (request.method === "POST" && url.pathname.endsWith("/join")) {
      if (!this.room) {
        return Response.json({ ok: false, error: "room_not_found" }, { status: 404 });
      }
      const body = await request.json().catch(() => ({}));
      if (body.name !== undefined && typeof body.name !== "string") {
        return Response.json({ ok: false, error: "invalid_name" }, { status: 400 });
      }
      if (wasRemoved(this.room, body.token)) {
        return Response.json({ ok: false, error: "removed_by_host" }, { status: 403 });
      }
      const token =
        typeof body.token === "string" && isRoomMember(this.room, body.token)
          ? body.token
          : crypto.randomUUID();
      const res = body.asSpectator === true
        ? joinAsSpectator(this.room, body.name, token, Date.now())
        : joinRoom(this.room, body.name, token, body.seat ?? null, Date.now());
      if (!res.ok) {
        return Response.json(res, { status: 400 });
      }
      this.saveRoom();
      await this.scheduleAlarm();
      this.broadcastState();
      return Response.json(res);
    }

    if (request.method === "POST" && url.pathname === "/session") {
      if (!this.room) return Response.json({ ok: false, error: "room_not_found" }, { status: 404 });
      const body = await request.json().catch(() => ({}));
      if (wasRemoved(this.room, body.token)) {
        return Response.json({ ok: false, error: "removed_by_host" });
      }
      return Response.json({ ok: isRoomMember(this.room, body.token) });
    }

    // 3b. Short-lived ICE/TURN credentials (room members only)
    if (request.method === "POST" && url.pathname.endsWith("/voice-ice")) {
      if (!this.room) {
        return Response.json({ ok: false, error: "room_not_found" }, { status: 404 });
      }
      const body = await request.json().catch(() => ({}));
      const token = String(body.token || "");
      if (!isRoomMember(this.room, token)) {
        return Response.json({ ok: false, error: "not_in_room" }, { status: 403 });
      }
      const { iceServers, hasTurn } = await this.mintIceServers();
      return Response.json({ ok: true, iceServers, hasTurn });
    }

    // 4. WebSocket upgrade (Hibernation API)
    if (url.pathname.endsWith("/ws")) {
      if (!this.room) {
        return new Response("Room not found", { status: 404 });
      }
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket", { status: 426 });
      }
      const token = url.searchParams.get("token") || "";
      let seat = markConnected(this.room, token, Date.now());
      const specIdx = findSpectatorByToken(this.room, token);
      if (seat === -1 && specIdx !== -1) {
        const sp = this.room.spectators[specIdx];
        sp.connected = true;
        sp.disconnectedAt = null;
        seat = -2; // spectator
      }
      if (seat === -1) {
        return new Response("Unauthorized player token", { status: 403 });
      }

      // Close any previous socket for the same token to avoid duplicates
      for (const existingWs of this.ctx.getWebSockets(token)) {
        try {
          existingWs.close(1000, "replaced");
        } catch {}
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, [token]);
      server.serializeAttachment({ token, seat });

      this.saveRoom();
      await this.scheduleAlarm();
      this.broadcastState();

      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("Not found", { status: 404 });
  }

  notifyRemoved(ws) {
    this.sendJson(ws, { type: "kicked" });
    try { ws.close(4003, "kicked"); } catch {}
  }

  async webSocketMessage(ws, message) {
    if (!this.room) {
      ws.close(1000, "room_expired");
      return;
    }
    const att = ws.deserializeAttachment();
    if (!att || !att.token) return;
    if (!isRoomMember(this.room, att.token)) {
      if (wasRemoved(this.room, att.token)) this.notifyRemoved(ws);
      return;
    }
    const senderIsSpectator = findSpectatorByToken(this.room, att.token) !== -1;
    if (typeof message !== "string" || message.length > MAX_MSG_BYTES) {
      this.sendJson(ws, { type: "error", error: "message_too_large" });
      return;
    }
    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }

    if (msg.type === "voice_signal") {
      if (!this.checkVoiceRateLimit(att.token)) {
        this.sendJson(ws, { type: "error", error: "rate_limited" });
        return;
      }
      const routed = routeVoiceSignal(this.room, att.token, {
        toSeat: msg.toSeat,
        signalType: msg.signalType,
        payload: msg.payload,
      });
      if (!routed.ok) return;
      for (const targetWs of this.ctx.getWebSockets(routed.targetToken)) {
        this.sendJson(targetWs, routed.message);
      }
      return;
    }

    if (!this.checkRateLimit(att.token)) {
      this.sendJson(ws, { type: "error", error: "rate_limited" });
      return;
    }

    const now = Date.now();
    let res = { ok: true };

    if (msg.type === "kick_spectator") {
      const kicked = kickSpectator(this.room, att.token, msg.spectatorId, now);
      if (!kicked.ok) {
        this.sendJson(ws, { type: "error", error: kicked.error });
        return;
      }
      this.saveRoom();
      for (const socket of this.ctx.getWebSockets(kicked.removedToken)) this.notifyRemoved(socket);
      for (const socket of this.ctx.getWebSockets()) {
        const sAtt = socket.deserializeAttachment();
        if (sAtt && sAtt.token && sAtt.token !== kicked.removedToken) {
          this.sendJson(socket, { type: "voice_peer_left", seat: kicked.voiceId });
        }
      }
      await this.scheduleAlarm();
      this.broadcastState();
      return;
    }

    const spectatorHostAllowed = ["voice_state", "take_seat_from_spectator", "kick_spectator", "mute_spectator", "update_settings", "start_game", "next_hand", "return_lobby", "toggle_bot", "fill_bots", "kick_player"];
    if (senderIsSpectator && att.token !== this.room.hostToken && !["voice_state", "take_seat_from_spectator"].includes(msg.type)) {
      this.sendJson(ws, { type: "error", error: "spectator_read_only" });
      return;
    }
    if (senderIsSpectator && att.token === this.room.hostToken && !spectatorHostAllowed.includes(msg.type)) {
      // Spectators can watch and talk, but never act in the game or manage the room.
      this.sendJson(ws, { type: "error", error: "spectator_read_only" });
      return;
    }

    if (msg.type === "kick_player") {
      const kicked = kickPlayer(this.room, att.token, msg.seat, now, {
        name: msg.name, status: msg.status, playerId: msg.playerId,
      });
      if (!kicked.ok) {
        this.sendJson(ws, { type: "error", error: kicked.error });
        return;
      }
      this.saveRoom();
      for (const socket of this.ctx.getWebSockets(kicked.removedToken)) this.notifyRemoved(socket);
      for (const socket of this.ctx.getWebSockets()) {
        const sAtt = socket.deserializeAttachment();
        if (sAtt && sAtt.token && sAtt.token !== kicked.removedToken) {
          this.sendJson(socket, { type: "voice_peer_left", seat: kicked.seat });
        }
      }
      await this.scheduleAlarm();
      this.broadcastState();
      return;
    }

    switch (msg.type) {
      case "pick_seat":
        res = pickSeat(this.room, att.token, msg.seat, now);
        break;
      case "toggle_bot":
        res = toggleSeatBot(this.room, att.token, msg.seat, now);
        break;
      case "fill_bots":
        res = fillEmptyWithBots(this.room, att.token, now);
        break;
      case "update_settings":
        res = updateSettings(this.room, att.token, msg.settings || {}, now);
        break;
      case "bot_takeover":
        res = setBotTakeover(this.room, att.token, msg.seat, msg.enabled, now);
        break;
      case "start_game":
        res = startGame(this.room, att.token, now);
        break;
      case "next_hand":
        res = startNextHand(this.room, att.token, now);
        break;
      case "return_lobby":
        res = returnToLobby(this.room, att.token, now);
        break;
      case "pause_declare":
        res = handlePauseDeclare(this.room, att.token, now);
        if (res.ok && !res.hasOptions) {
          this.sendJson(ws, { type: "notice", key: "no_decl_yet" });
          return;
        }
        break;
      case "declare":
        res = handleDeclare(this.room, att.token, msg.suit, msg.strength, now);
        break;
      case "pass_declare":
        res = handlePassDeclare(this.room, att.token, now);
        break;
      case "bury":
        res = handleBury(this.room, att.token, msg.cardIds, now);
        break;
      case "play":
        res = handlePlay(this.room, att.token, msg.cardIds, now);
        break;
      case "continue_trick":
        res = handleContinueTrick(this.room, att.token, now);
        break;
      case "voice_state":
        res = setVoiceState(this.room, att.token, { joined: msg.joined, muted: msg.muted }, now);
        break;
      case "become_spectator":
        res = becomeSpectator(this.room, att.token, now);
        break;
      case "take_seat_from_spectator":
        res = spectatorTakeSeat(this.room, att.token, Number.isInteger(msg.seat) ? msg.seat : null, now);
        break;
      case "mute_spectator":
        res = setSpectatorHostMute(this.room, att.token, msg.spectatorId, msg.muted !== false, now);
        break;
      default:
        res = { ok: false, error: "unknown_action" };
    }

    if (!res.ok) {
      this.sendJson(ws, {
        type: "error",
        error: res.error,
        reasonParams: res.reasonParams || null,
      });
      return;
    }

    this.saveRoom();
    await this.scheduleAlarm();
    this.broadcastState();
  }

  async webSocketClose(ws, code, reason) {
    if (!this.room) return;
    const att = ws.deserializeAttachment();
    if (!att || !att.token) return;
    // Only mark disconnected if no other active socket exists for this token
    const remaining = this.ctx.getWebSockets(att.token).filter(
      (s) => s !== ws && (s.readyState === undefined || s.readyState === 1)
    );
    if (remaining.length === 0) {
      const seat = findSeatByToken(this.room, att.token);
      if (seat !== -1) {
        markDisconnected(this.room, seat, Date.now());
        this.saveRoom();
        this.broadcastState();
      } else {
        const specIdx = findSpectatorByToken(this.room, att.token);
        if (specIdx !== -1) {
          const sp = this.room.spectators[specIdx];
          sp.connected = false;
          sp.disconnectedAt = Date.now();
          sp.voiceJoined = false;
          sp.voiceMuted = false;
          this.saveRoom();
          this.broadcastState();
        }
      }
    }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws, 1011, "error");
  }

  isExpired(now = Date.now()) {
    return !!this.room && now - this.room.lastActivityAt >= ROOM_IDLE_TTL_MS;
  }

  cleanupRoom() {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(1000, "room_expired");
      } catch {}
    }
    this.room = null;
    this.rateBuckets.clear();
    this.voiceRateBuckets.clear();
    this.ctx.storage.sql.exec("DELETE FROM room_state");
  }

  async alarm() {
    if (!this.room) return;
    const now = Date.now();
    const diagnostics = this.env?.BOT_DIAGNOSTICS === "1";
    setBotDiagnostics(diagnostics);
    const { changed, expired } = tickRoom(this.room, now);
    if (diagnostics) {
      console.log("bot-step", JSON.stringify(getLastBotDiagnostic() || { phase: this.room?.match?.phase, changed }));
    }
    if (expired) {
      this.cleanupRoom();
      return;
    }
    if (changed) {
      this.saveRoom();
      this.broadcastState();
    }
    await this.scheduleAlarm();
  }
}
