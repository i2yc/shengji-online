// Cloudflare Worker entrypoint for Sheng Ji Online (升级联机版).
// Routes room creation, join, info, and WebSocket upgrades to per-room Durable Objects.
import { parseRoomName, decodeRoomPath } from "../../src/roomNames.js";

export { ShengjiRoom } from "./room.js";

const ALLOWED_ORIGIN = "https://i2yc.github.io";
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // No 0/O/1/I

function generateRoomCode(len = 4) {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < len; i++) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return out;
}

function corsHeaders(origin) {
  const headers = new Headers();
  if (origin === ALLOWED_ORIGIN) {
    headers.set("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
    headers.set("Vary", "Origin");
  }
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type");
  return headers;
}

function withCors(response, origin) {
  const res = new Response(response.body, response);
  const cors = corsHeaders(origin);
  cors.forEach((v, k) => res.headers.set(k, v));
  return res;
}

function isOriginAllowed(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return false;
  return origin === ALLOWED_ORIGIN;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    // Health check (safe GET, no state)
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/api/health")) {
      return withCors(
        Response.json({ ok: true, service: "shengji-online-api", version: 1 }),
        origin
      );
    }

    // CORS preflight
    if (request.method === "OPTIONS") {
      if (!isOriginAllowed(request)) {
        return new Response("Forbidden origin", { status: 403 });
      }
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    // Strict origin enforcement on all API & WebSocket routes
    if (!isOriginAllowed(request)) {
      return Response.json(
        { ok: false, error: "forbidden_origin" },
        { status: 403 }
      );
    }

    // POST /api/rooms -> create a new room with a unique 4-char code
    if (request.method === "POST" && url.pathname === "/api/rooms") {
      const parsedBody = await request.json().catch(() => ({}));
      const body = parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody) ? parsedBody : {};
      const custom = body.roomName;
      if (custom !== undefined && custom !== null && !(typeof custom === "string" && custom.trim() === "")) {
        const parsed = parseRoomName(custom);
        if (!parsed.ok) {
          return withCors(Response.json({ ok: false, error: "invalid_room_name" }, { status: 400 }), origin);
        }
        const stub = env.SHENGJI_ROOMS.getByName(parsed.code);
        const resp = await stub.fetch("https://room.internal/create", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code: parsed.code, roomName: parsed.display, name: body.name || "", numPlayers: body.numPlayers === 6 ? 6 : 4 }),
        });
        if (resp.status === 409) {
          await resp.body?.cancel();
          return withCors(Response.json({ ok: false, error: "room_name_taken" }, { status: 409 }), origin);
        }
        return withCors(resp, origin);
      }
      for (let attempt = 0; attempt < 6; attempt++) {
        const code = generateRoomCode(4);
        const stub = env.SHENGJI_ROOMS.getByName(code);
        const resp = await stub.fetch("https://room.internal/create", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code, name: body.name || "", numPlayers: body.numPlayers === 6 ? 6 : 4 }),
        });
        if (resp.status !== 409) {
          return withCors(resp, origin);
        }
      }
      return withCors(
        Response.json({ ok: false, error: "code_collision" }, { status: 503 }),
        origin
      );
    }

    // /api/rooms/:code/(info|join|ws)
    const match = url.pathname.match(/^\/api\/rooms\/([^/]+)\/(info|join|session|voice-ice|ws)$/);
    if (match) {
      const parsed = decodeRoomPath(match[1]);
      const code = parsed.code;
      const action = match[2];
      if (!parsed.ok) {
        return withCors(
          Response.json({ ok: false, error: "invalid_room_code" }, { status: 400 }),
          origin
        );
      }
      const stub = env.SHENGJI_ROOMS.getByName(code);
      if (action === "ws") {
        // Forward WebSocket upgrade directly without wrapping Response
        const wsUrl = new URL("https://room.internal/ws");
        wsUrl.search = url.search;
        return stub.fetch(new Request(wsUrl.toString(), request));
      }
      const fwdUrl = `https://room.internal/${action}`;
      const resp = await stub.fetch(
        new Request(fwdUrl, {
          method: request.method,
          headers: { "Content-Type": "application/json" },
          body: request.method === "POST" ? request.body : undefined,
        })
      );
      return withCors(resp, origin);
    }

    return withCors(Response.json({ ok: false, error: "not_found" }, { status: 404 }), origin);
  },
};
