import test from "node:test";
import assert from "node:assert/strict";

import {
  createRoomState,
  joinRoom,
  markConnected,
  markDisconnected,
  fillEmptyWithBots,
  kickPlayer,
  setVoiceState,
  routeVoiceSignal,
  sanitizeStateForSeat,
} from "../worker/src/roomLogic.js";

test("voice signaling: only connected room humans in voice can relay targeted signals", () => {
  const now = 1_000_000;
  const room = createRoomState("VOIC", "Judy", "tok-0", now, 6);
  markConnected(room, "tok-0", now);

  const j1 = joinRoom(room, "小美", "tok-1", null, now);
  assert.equal(j1.ok, true);
  markConnected(room, "tok-1", now);

  const j2 = joinRoom(room, "大明", "tok-2", null, now);
  assert.equal(j2.ok, true);
  markConnected(room, "tok-2", now);

  // Fill seats 3, 4, 5 with bots
  fillEmptyWithBots(room, "tok-0", now);

  // Non-member rejected
  assert.equal(setVoiceState(room, "tok-stranger", { joined: true }, now).ok, false);
  assert.equal(routeVoiceSignal(room, "tok-stranger", { toSeat: 1, signalType: "offer", payload: {} }).ok, false);

  // Cannot signal before joining voice
  assert.equal(routeVoiceSignal(room, "tok-0", { toSeat: 1, signalType: "offer", payload: {} }).ok, false);

  // Seat 0 and seat 1 join voice; seat 2 has not joined yet
  assert.equal(setVoiceState(room, "tok-0", { joined: true, muted: false }, now).ok, true);
  assert.equal(setVoiceState(room, "tok-1", { joined: true, muted: true }, now).ok, true);

  // Targeted delivery from seat 0 -> seat 1 succeeds and targets ONLY tok-1
  const routed = routeVoiceSignal(room, "tok-0", {
    toSeat: 1,
    signalType: "offer",
    payload: { type: "offer", sdp: "v=0..." },
  });
  assert.equal(routed.ok, true);
  assert.equal(routed.fromSeat, 0);
  assert.equal(routed.toSeat, 1);
  assert.equal(routed.targetToken, "tok-1");
  assert.equal(routed.message.type, "voice_signal");
  assert.equal(routed.message.fromSeat, 0);

  // Cannot signal seat 2 (not in voice), cannot signal self, cannot signal bots (seat 3)
  assert.equal(routeVoiceSignal(room, "tok-0", { toSeat: 2, signalType: "offer", payload: {} }).ok, false);
  assert.equal(routeVoiceSignal(room, "tok-0", { toSeat: 0, signalType: "offer", payload: {} }).ok, false);
  assert.equal(routeVoiceSignal(room, "tok-0", { toSeat: 3, signalType: "offer", payload: {} }).ok, false);
  assert.equal(routeVoiceSignal(room, "tok-0", { toSeat: 1, signalType: "bogus", payload: {} }).ok, false);

  // Sanitized state exposes voiceJoined and voiceMuted accurately
  const view0 = sanitizeStateForSeat(room, 0, now);
  assert.equal(view0.seats[0].voiceJoined, true);
  assert.equal(view0.seats[0].voiceMuted, false);
  assert.equal(view0.seats[1].voiceJoined, true);
  assert.equal(view0.seats[1].voiceMuted, true);
  assert.equal(view0.seats[2].voiceJoined, false);
  assert.equal(view0.seats[3].voiceJoined, false);
});

test("voice signaling: kicked player and disconnected player are excluded immediately", () => {
  const now = 2_000_000;
  const room = createRoomState("KVOI", "Judy", "tok-0", now, 4);
  markConnected(room, "tok-0", now);
  joinRoom(room, "小美", "tok-1", null, now);
  markConnected(room, "tok-1", now);
  joinRoom(room, "大明", "tok-2", null, now);
  markConnected(room, "tok-2", now);

  setVoiceState(room, "tok-0", { joined: true }, now);
  setVoiceState(room, "tok-1", { joined: true }, now);
  setVoiceState(room, "tok-2", { joined: true }, now);

  // Kick seat 1 -> seat 1 cannot send or receive signals
  assert.equal(kickPlayer(room, "tok-0", 1, now).ok, true);
  assert.equal(routeVoiceSignal(room, "tok-1", { toSeat: 0, signalType: "ice", payload: {} }).ok, false);
  assert.equal(routeVoiceSignal(room, "tok-0", { toSeat: 1, signalType: "ice", payload: {} }).ok, false);

  // Disconnect seat 2 -> voiceJoined cleared, cannot send or receive signals
  markDisconnected(room, 2, now);
  assert.equal(room.seats[2].voiceJoined, false);
  assert.equal(routeVoiceSignal(room, "tok-0", { toSeat: 2, signalType: "ice", payload: {} }).ok, false);
  assert.equal(routeVoiceSignal(room, "tok-2", { toSeat: 0, signalType: "ice", payload: {} }).ok, false);
});
