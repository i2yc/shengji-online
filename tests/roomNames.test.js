import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { parseRoomName, canonicalRoomCode, decodeRoomPath } from "../src/roomNames.js";
import { renderQrSvg } from "../src/ui/qrcode.js";
import { createRoomState, ROOM_IDLE_TTL_MS } from "../worker/src/roomLogic.js";

// Load the actual Worker and Durable Object with an in-memory SQLite adapter.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") return { url: "mock:cloudflare-workers", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:cloudflare-workers") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
      };
    }
    return nextLoad(url, context);
  },
});

class FakeResponsePair {
  constructor(request, response) { this.request = request; this.response = response; }
}
globalThis.WebSocketRequestResponsePair = FakeResponsePair;
// Cloudflare accepts streamed request bodies without Node's duplex option.
const NativeRequest = globalThis.Request;
globalThis.Request = class extends NativeRequest {
  constructor(input, init) {
    super(input, init?.body instanceof ReadableStream ? { ...init, duplex: "half" } : init);
  }
};

const worker = (await import("../worker/src/index.js")).default;
const { ShengjiRoom } = await import("../worker/src/room.js");

function harness() {
  const rooms = new Map();
  const env = {
    SHENGJI_ROOMS: {
      getByName(name) {
        if (!rooms.has(name)) rooms.set(name, makeInstance());
        return rooms.get(name);
      },
    },
  };
  async function call(method, path, body) {
    const resp = await worker.fetch(new Request("https://api.test" + path, {
      method,
      headers: { Origin: "https://i2yc.github.io", "Content-Type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }), env);
    return { status: resp.status, data: await resp.json() };
  }
  return { rooms, env, call };
}

function makeContext(existing) {
  if (existing) return existing;
  const db = new DatabaseSync(":memory:");
  const sockets = [];
  return {
    db,
    sockets,
    blockConcurrencyWhile(fn) { return fn(); },
    setWebSocketAutoResponse() {},
    getWebSockets(tag) {
      return tag === undefined ? sockets : sockets.filter(s => s.tag === tag);
    },
    storage: {
      alarm: null,
      async setAlarm(t) { this.alarm = t; },
      sql: {
        exec(query, ...args) {
          const stmt = db.prepare(query);
          const rows = stmt.columns().length ? stmt.all(...args) : (stmt.run(...args), []);
          return { toArray: () => rows };
        },
      },
    },
  };
}

function makeInstance() {
  const ctx = makeContext();
  const room = new ShengjiRoom(ctx, {});
  return {
    get instance() { return this._instance; },
    _instance: room,
    reload() { this._instance = new ShengjiRoom(ctx, {}); },
    fetch(input, init) {
      const req = input instanceof Request ? input : new Request(input, init);
      return this._instance.fetch(req);
    },
  };
}

const path = (name, action = "info") => "/api/rooms/" + encodeURIComponent(name) + "/" + action;

test("room names are trimmed, NFC-normalized and case-insensitive", () => {
  assert.deepEqual(parseRoomName("  牌神Ab_12-  "), { ok: true, code: "牌神AB_12-", display: "牌神Ab_12-" });
  assert.deepEqual(parseRoomName("Cafe\u0301"), { ok: true, code: "CAFÉ", display: "Café" });
  for (const good of ["牌神", "ab", "01", "ABCD", "ABCDEF", "一二三四五六七八九十", "𠮷𠮷", "A_1-b"]) {
    assert.equal(parseRoomName(good).ok, true, good);
  }
  for (const bad of ["", " ", "a", "一二三四五六七八九十一", "牌 神", "牌神😀", "a.b", "a/b", "a?b", "a%b", "<b>", "__", "--", 123, null, {}]) {
    assert.equal(parseRoomName(bad).ok, false, String(bad));
  }
  assert.equal(decodeRoomPath(encodeURIComponent("牌神")).code, "牌神");
  assert.equal(decodeRoomPath("%E7%89").ok, false);
  assert.equal(decodeRoomPath("a%2Fb").ok, false);
  assert.equal(canonicalRoomCode("abcd"), "ABCD");
});

test("custom rooms preserve display names and reject duplicate names", async () => {
  const h = harness();
  const created = await h.call("POST", "/api/rooms", { name: "Host", roomName: "  牌神Ab  ", numPlayers: 6 });
  assert.equal(created.status, 200);
  assert.equal(created.data.code, "牌神AB");
  assert.equal(created.data.roomName, "牌神Ab");
  assert.deepEqual([...h.rooms.keys()], ["牌神AB"]);

  for (const duplicate of ["牌神Ab", "牌神AB", " 牌神ab "]) {
    const res = await h.call("POST", "/api/rooms", { name: "Other", roomName: duplicate });
    assert.equal(res.status, 409);
    assert.equal(res.data.error, "room_name_taken");
  }

  const info = await h.call("GET", path("牌神ab"));
  assert.equal(info.status, 200);
  assert.equal(info.data.roomName, "牌神Ab");
  assert.equal(info.data.numPlayers, 6);

  const joined = await h.call("POST", path("牌神AB", "join"), { name: "Player" });
  assert.equal(joined.status, 200);
  const watcher = await h.call("POST", path("牌神Ab", "join"), { name: "Watcher", asSpectator: true });
  assert.equal(watcher.status, 200);
  const session = await h.call("POST", path("牌神ab", "session"), { token: watcher.data.token });
  assert.equal(session.data.ok, true);

  const room = h.rooms.get("牌神AB").instance;
  const sent = [];
  room.ctx.sockets.push(
    { deserializeAttachment: () => ({ token: created.data.token }), send: (m) => sent.push(JSON.parse(m)) },
    { deserializeAttachment: () => ({ token: watcher.data.token }), send: (m) => sent.push(JSON.parse(m)) },
  );
  room.broadcastState();
  assert.equal(sent.length, 2);
  for (const state of sent) {
    assert.equal(state.code, "牌神AB");
    assert.equal(state.roomName, "牌神Ab");
  }
});

test("concurrent creation of the same name creates only one room", async () => {
  const h = harness();
  const results = await Promise.all([1, 2, 3].map((n) =>
    h.call("POST", "/api/rooms", { name: "Host" + n, roomName: "牌神" })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409]);
});

test("invalid names are rejected and blank names generate random codes", async () => {
  const h = harness();
  for (const roomName of ["x", "hello world", "😀😀", "a/b", 42, []]) {
    const res = await h.call("POST", "/api/rooms", { roomName });
    assert.equal(res.status, 400);
    assert.equal(res.data.error, "invalid_room_name");
  }
  assert.equal(h.rooms.size, 0);
  for (const body of [{}, { roomName: "" }, { roomName: "   " }, { roomName: null }]) {
    const res = await h.call("POST", "/api/rooms", body);
    assert.equal(res.status, 200);
    assert.match(res.data.code, /^[A-HJ-NP-Z2-9]{4}$/);
    assert.equal((await h.call("GET", path(res.data.code))).status, 200);
  }
  for (const bad of ["%ZZ", "a%2Fb", encodeURIComponent("a b"), "x"]) {
    const res = await h.call("GET", "/api/rooms/" + bad + "/info");
    assert.equal(res.status, 400);
    assert.equal(res.data.error, "invalid_room_code");
  }
});

test("existing legacy rooms remain accessible and share the namespace", async () => {
  const h = harness();
  const stub = h.env.SHENGJI_ROOMS.getByName("ABCD");
  const legacy = createRoomState("ABCD", "OldHost", "old-token", Date.now(), 4);
  stub.instance.room = legacy;
  stub.instance.saveRoom();
  stub.reload();
  const info = await h.call("GET", "/api/rooms/abcd/info");
  assert.equal(info.status, 200);
  assert.equal(info.data.code, "ABCD");
  assert.equal(info.data.roomName, "ABCD");
  const session = await h.call("POST", "/api/rooms/ABCD/session", { token: "old-token" });
  assert.equal(session.data.ok, true);
  const duplicate = await h.call("POST", "/api/rooms", { roomName: "abcd" });
  assert.equal(duplicate.status, 409);

  // A generated random code that matches a custom room must retry another code.
  const original = crypto.getRandomValues;
  let calls = 0;
  crypto.getRandomValues = function (arr) {
    if (arr instanceof Uint8Array && arr.length === 4 && calls++ === 0) {
      arr.set([0, 1, 2, 3]); // ABCD
      return arr;
    }
    return original.call(this, arr);
  };
  try {
    const random = await h.call("POST", "/api/rooms", {});
    assert.equal(random.status, 200);
    assert.notEqual(random.data.code, "ABCD");
  } finally {
    crypto.getRandomValues = original;
  }
});

test("expired rooms release their names after alarm cleanup or before the alarm", async () => {
  const h = harness();
  const first = await h.call("POST", "/api/rooms", { name: "First", roomName: "牌神" });
  const stub = h.rooms.get("牌神");

  stub.instance.room.lastActivityAt = Date.now() - ROOM_IDLE_TTL_MS + 60000;
  stub.instance.saveRoom();
  assert.equal((await h.call("POST", "/api/rooms", { roomName: "牌神" })).status, 409);

  stub.instance.room.lastActivityAt = Date.now() - ROOM_IDLE_TTL_MS - 1;
  stub.instance.saveRoom();
  let closed = false;
  stub.instance.ctx.sockets.push({
    close() { closed = true; },
    deserializeAttachment: () => ({ token: first.data.token }),
  });
  await stub.instance.alarm();
  assert.equal(closed, true);
  assert.equal(stub.instance.room, null);
  assert.equal(stub.instance.ctx.storage.sql.exec("SELECT * FROM room_state").toArray().length, 0);
  stub.instance.ctx.sockets.length = 0;

  stub.reload();
  const second = await h.call("POST", "/api/rooms", { name: "Second", roomName: "牌神" });
  assert.equal(second.status, 200);
  assert.notEqual(second.data.token, first.data.token);
  const old = await h.call("POST", path("牌神", "session"), { token: first.data.token });
  assert.equal(old.data.ok, false);

  // Expired, but the alarm has not fired: creation still succeeds.
  stub.instance.room.lastActivityAt = Date.now() - ROOM_IDLE_TTL_MS;
  stub.instance.saveRoom();
  const third = await h.call("POST", "/api/rooms", { name: "Third", roomName: "牌神" });
  assert.equal(third.status, 200);
  assert.notEqual(third.data.token, second.data.token);

  // Other requests do not revive an expired room.
  stub.instance.room.lastActivityAt = Date.now() - ROOM_IDLE_TTL_MS - 1;
  stub.instance.saveRoom();
  assert.equal((await h.call("POST", path("牌神", "join"), { name: "Late" })).status, 404);
  assert.equal((await h.call("POST", "/api/rooms", { roomName: "牌神" })).status, 200);
});

test("QR codes support the longest allowed encoded room names", () => {
  for (const name of ["ABCD", "牌神", "一二三四五六七八九十", "𠮷".repeat(10)]) {
    const svg = renderQrSvg("https://i2yc.github.io/shengji-online/?room=" + encodeURIComponent(name));
    assert.match(svg, /^<svg /);
  }
});
