import test from "node:test";
import assert from "node:assert/strict";
import {
  createRoomState, joinRoom, joinAsSpectator, markConnected, becomeSpectator, spectatorTakeSeat,
  kickSpectator, setSpectatorHostMute, updateSettings, fillEmptyWithBots, startGame,
  sanitizeStateForSeat, sanitizeStateForSpectator, setVoiceState, routeVoiceSignal,
  findSpectatorByToken, isRoomMember, MAX_SPECTATORS,
} from "../worker/src/roomLogic.js";

function setup(n = 4) {
  const room = createRoomState("SPEC", "Host", "tok-h", 1000, n);
  markConnected(room, "tok-h", 1000);
  return room;
}

test("spectator join works for full and in-progress rooms, limit enforced", () => {
  const room = setup(4);
  joinRoom(room, "B", "tok-b", null, 1000);
  joinRoom(room, "C", "tok-c", null, 1000);
  joinRoom(room, "D", "tok-d", null, 1000);
  assert.equal(joinRoom(room, "E", "tok-e", null, 1000).error, "room_full");
  const s1 = joinAsSpectator(room, "Watcher1", "tok-w1", 1000);
  assert.equal(s1.ok, true);
  assert.equal(s1.spectator, true);
  fillEmptyWithBots(room, "tok-h", 1000);
  startGame(room, "tok-h", 1000);
  assert.equal(joinRoom(room, "Late", "tok-late", null, 1000).error, "game_already_started");
  const s2 = joinAsSpectator(room, "Watcher2", "tok-w2", 1000);
  assert.equal(s2.ok, true, "spectator can join mid-game");
  assert.equal(joinAsSpectator(room, "W3", "tok-w3", 1000).ok, true);
  assert.equal(joinAsSpectator(room, "W4", "tok-w4", 1000).ok, true);
  assert.equal(room.spectators.length, MAX_SPECTATORS);
  assert.equal(joinAsSpectator(room, "W5", "tok-w5", 1000).error, "spectators_full");
  // reconnect by token
  const again = joinAsSpectator(room, "Watcher1", "tok-w1", 1000);
  assert.equal(again.reconnected, true);
  assert.equal(room.spectators.length, MAX_SPECTATORS);
  assert.equal(isRoomMember(room, "tok-w2"), true);
});

test("spectator state never contains any hand or buried kitty during play", () => {
  const room = setup(6);
  fillEmptyWithBots(room, "tok-h", 1000);
  startGame(room, "tok-h", 1000);
  joinAsSpectator(room, "W", "tok-w", 1000);
  // force dealt hands
  const h = room.match.hand;
  for (let i = 0; i < 6; i++) h.hands[i] = [{ id: "secret-" + i, suit: "S", rank: "A" }];
  h.kitty = [{ id: "kitty-secret", suit: "H", rank: "K" }];
  room.match.phase = "playing";
  const view = sanitizeStateForSpectator(room, 0, 1000);
  const json = JSON.stringify(view);
  assert.equal(view.isSpectator, true);
  assert.equal(view.mySeat, -1);
  assert.deepEqual(view.match.hand.myHand, []);
  assert.equal(view.match.hand.kitty, null);
  assert.equal(json.includes("secret-"), false, "no hand cards leaked");
  assert.equal(json.includes("kitty-secret"), false, "kitty hidden during play");
  assert.equal(json.includes("dealDeck"), false);
  assert.equal(json.includes("tok-"), false, "no tokens leaked");
  assert.equal(view.match.hand.handCounts.length, 6);
  // after hand ends kitty is revealed like players see
  room.match.phase = "hand_summary";
  const end = sanitizeStateForSpectator(room, 0, 1000);
  assert.equal(end.match.hand.kitty[0].id, "kitty-secret");
  assert.deepEqual(end.match.hand.myHand, []);
  // players still see their own hand
  h.hands[0] = [{ id: "secret-0" }];
  const pv = sanitizeStateForSeat(room, 0, 1000);
  assert.equal(pv.match.hand.myHand.length, 1);
  assert.equal(pv.spectators.length, 1);
  assert.equal(pv.spectators[0].name, "W");
});

test("lobby switching between seat and spectator", () => {
  const room = setup(4);
  joinRoom(room, "B", "tok-b", null, 1000);
  assert.equal(becomeSpectator(room, "tok-b", 1000).ok, true);
  assert.equal(room.seats[1].type, "empty");
  assert.equal(room.spectators.length, 1);
  assert.equal(findSpectatorByToken(room, "tok-b"), 0);
  const seatRes = spectatorTakeSeat(room, "tok-b", 3, 1000);
  assert.equal(seatRes.ok, true);
  assert.equal(room.seats[3].token, "tok-b");
  assert.equal(room.spectators.length, 0);
  // host becomes spectator and stays host
  assert.equal(becomeSpectator(room, "tok-h", 1000).ok, true);
  const hv = sanitizeStateForSpectator(room, 0, 1000);
  assert.equal(hv.isHost, true);
});

test("host mute and kick spectator; kicked token blocked", () => {
  const room = setup(4);
  joinAsSpectator(room, "W", "tok-w", 1000);
  const id = room.spectators[0].id;
  assert.equal(setSpectatorHostMute(room, "tok-w", id, true, 1000).error, "host_only");
  assert.equal(setSpectatorHostMute(room, "tok-h", id, true, 1000).ok, true);
  assert.equal(sanitizeStateForSpectator(room, 0, 1000).hostMutedMe, true);
  assert.equal(sanitizeStateForSeat(room, 0, 1000).spectators[0].silenced, true);
  assert.equal(kickSpectator(room, "tok-b", id, 1000).error, "host_only");
  const k = kickSpectator(room, "tok-h", id, 1000);
  assert.equal(k.ok, true);
  assert.equal(k.removedToken, "tok-w");
  assert.equal(room.spectators.length, 0);
  assert.equal(joinAsSpectator(room, "W", "tok-w", 1000).error, "removed_by_host");
  assert.equal(joinRoom(room, "W", "tok-w", null, 1000).error, "removed_by_host");
});

test("voice signaling between spectators and players", () => {
  const room = setup(4);
  joinRoom(room, "B", "tok-b", null, 1000);
  markConnected(room, "tok-b", 1000);
  joinAsSpectator(room, "W", "tok-w", 1000);
  const vid = room.spectators[0].voiceId;
  assert.ok(vid >= 100);
  setVoiceState(room, "tok-h", { joined: true }, 1000);
  setVoiceState(room, "tok-b", { joined: true }, 1000);
  assert.equal(routeVoiceSignal(room, "tok-w", { toSeat: 0, signalType: "offer", payload: {} }).ok, false);
  assert.equal(setVoiceState(room, "tok-w", { joined: true }, 1000).ok, true);
  const a = routeVoiceSignal(room, "tok-w", { toSeat: 0, signalType: "offer", payload: { sdp: 1 } });
  assert.equal(a.ok, true);
  assert.equal(a.targetToken, "tok-h");
  assert.equal(a.message.fromSeat, vid);
  const b = routeVoiceSignal(room, "tok-b", { toSeat: vid, signalType: "answer", payload: {} });
  assert.equal(b.ok, true);
  assert.equal(b.targetToken, "tok-w");
  assert.equal(routeVoiceSignal(room, "tok-w", { toSeat: vid, signalType: "ice", payload: {} }).ok, false);
  assert.equal(routeVoiceSignal(room, "stranger", { toSeat: vid, signalType: "ice", payload: {} }).ok, false);
  // bots cannot be targets
  fillEmptyWithBots(room, "tok-h", 1000);
  assert.equal(routeVoiceSignal(room, "tok-w", { toSeat: 2, signalType: "ice", payload: {} }).ok, false);
  // spectatorsCanTalk toggle reflected
  updateSettings(room, "tok-h", { spectatorsCanTalk: false }, 1000);
  assert.equal(sanitizeStateForSpectator(room, 0, 1000).hostMutedMe, true);
});
