import test from "node:test";
import assert from "node:assert/strict";
import {
  createRoomState,
  joinRoom,
  markConnected,
  markDisconnected,
  pickSeat,
  toggleSeatBot,
  fillEmptyWithBots,
  updateSettings,
  setBotTakeover,
  startGame,
  handlePauseDeclare,
  handleDeclare,
  handlePassDeclare,
  handleBury,
  handlePlay,
  handleContinueTrick,
  tickRoom,
  sanitizeStateForSeat,
  ROOM_IDLE_TTL_MS,
} from "../worker/src/roomLogic.js";
import { chooseKittyBurial, choosePlay } from "../src/ai/index.js";

function seededRng(seed = 42) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

test("Lobby: create, join 4 players, pick seats, settings, and anti-cheat sanitization", () => {
  const room = createRoomState("ABCD", "Judy", "tok0", 1000);
  markConnected(room, "tok0", 1001);
  assert.equal(room.seats[0].name, "Judy");

  const j1 = joinRoom(room, "Alice", "tok1", 2, 1002); // Partner seat North
  assert.equal(j1.ok, true);
  assert.equal(j1.seat, 2);

  const j2 = joinRoom(room, "Bob", "tok2", null, 1003);
  assert.equal(j2.ok, true);
  assert.equal(j2.seat, 1);

  // Move Bob from seat 1 to seat 3
  const mv = pickSeat(room, "tok2", 3, 1004);
  assert.equal(mv.ok, true);
  assert.equal(room.seats[3].name, "Bob");
  assert.equal(room.seats[1].type, "empty");

  // Non-host cannot update settings
  assert.equal(updateSettings(room, "tok1", { allowThrows: false }).ok, false);
  assert.equal(updateSettings(room, "tok0", { allowThrows: false, dealSpeed: "fast" }).ok, true);
  assert.equal(room.settings.allowThrows, false);

  // Join 4th player
  const j3 = joinRoom(room, "Carol", "tok3", null, 1005);
  assert.equal(j3.ok, true);
  assert.equal(j3.seat, 1);

  // Room full rejects 5th
  const j4 = joinRoom(room, "Dave", "tok4", null, 1006);
  assert.equal(j4.ok, false);
  assert.equal(j4.error, "room_full");

  // Sanitized view never exposes tokens
  const view0 = sanitizeStateForSeat(room, 0, 1010);
  for (const s of view0.seats) {
    assert.equal("token" in s, false);
  }
});

test("Full 4-human hand: deal, declare, bury, 25 tricks, scoring, and anti-cheat hand isolation", () => {
  let now = 10_000;
  const rng = seededRng(12345);
  const room = createRoomState("PLAY", "Judy", "t0", now);
  markConnected(room, "t0", now);
  joinRoom(room, "E", "t1", 1, now);
  joinRoom(room, "N", "t2", 2, now);
  joinRoom(room, "W", "t3", 3, now);
  updateSettings(room, "t0", { dealSpeed: "fast", allowThrows: true }, now);

  assert.equal(startGame(room, "t0", now, rng).ok, true);
  assert.equal(room.match.phase, "dealing");

  let declared = false;
  let guard = 0;
  while (room.match.phase === "dealing" || room.match.phase === "declare_wait") {
    guard++;
    assert.ok(guard < 200, "dealing loop guard");
    now += 1000;
    tickRoom(room, now, rng);

    // Check anti-cheat: each player sees ONLY their own hand
    for (let s = 0; s < 4; s++) {
      const v = sanitizeStateForSeat(room, s, now);
      assert.equal(v.match.hand.myHand.length, room.match.hand.hands[s].length);
      assert.equal(v.match.hand.kitty, null);
      assert.equal("hands" in v.match.hand, false);
      assert.equal("dealDeck" in v.match.hand, false);
    }

    // First player who can declare does so
    if (!declared) {
      for (let s = 0; s < 4; s++) {
        const v = sanitizeStateForSeat(room, s, now);
        if (v.match.hand.availableDeclarations.length > 0) {
          const opt = v.match.hand.availableDeclarations[0];
          const dRes = handleDeclare(room, `t${s}`, opt.suit, opt.strength, now);
          assert.equal(dRes.ok, true);
          declared = true;
          break;
        }
      }
    } else if (room.timers.declarePauseUntil != null) {
      // Pass remaining declare pauses
      for (let s = 0; s < 4; s++) {
        handlePassDeclare(room, `t${s}`, now);
      }
    }
  }

  assert.equal(room.match.phase, "bury");
  assert.equal(declared, true);
  const dealer = room.match.hand.dealer;
  assert.equal(room.match.hand.hands[dealer].length, 33);

  // Non-dealer cannot bury
  const other = (dealer + 1) % 4;
  assert.equal(handleBury(room, `t${other}`, room.match.hand.hands[other].slice(0, 8).map(c => c.id), now).ok, false);

  // Dealer buries 8 cards
  const toBury = chooseKittyBurial(room.match, dealer, "normal");
  assert.equal(handleBury(room, `t${dealer}`, toBury.map(c => c.id), now).ok, true);
  assert.equal(room.match.phase, "playing");

  // Play all 25 tricks
  let tricksPlayed = 0;
  while (room.match.phase === "playing") {
    if (room.timers.trickPauseUntil != null) {
      // All 4 humans click continue
      for (let s = 0; s < 4; s++) handleContinueTrick(room, `t${s}`, now);
      assert.equal(room.timers.trickPauseUntil, null);
      tricksPlayed++;
      continue;
    }
    const turn = room.match.hand.currentTurn;
    const cards = choosePlay(room.match, turn, "normal", rng);
    const pRes = handlePlay(room, `t${turn}`, cards.map(c => c.id), now);
    assert.equal(pRes.ok, true, `play failed: ${pRes.error}`);
    now += 100;
  }

  assert.equal(room.match.phase, "hand_summary");
  assert.ok(tricksPlayed >= 1 && tricksPlayed <= 24);
  assert.equal(room.match.hand.hands.every(h => h.length === 0), true);
  assert.ok(room.match.hand.outcome != null);

  // Kitty is revealed in hand_summary
  const summaryView = sanitizeStateForSeat(room, 0, now);
  assert.equal(summaryView.match.hand.kitty.length, 8);
});

test("2 humans + 2 bots + disconnect/reconnect + bot takeover + 24h idle expiry", () => {
  let now = 50_000;
  const rng = seededRng(99);
  const room = createRoomState("BOT2", "Judy", "h0", now);
  markConnected(room, "h0", now);
  joinRoom(room, "Friend", "h2", 2, now);
  fillEmptyWithBots(room, "h0", now);
  assert.equal(room.seats[1].type, "bot");
  assert.equal(room.seats[3].type, "bot");

  startGame(room, "h0", now, rng);

  // Fast-forward dealing
  while (room.match.phase === "dealing" || room.match.phase === "declare_wait") {
    now += 7000;
    tickRoom(room, now, rng);
  }
  assert.equal(room.match.phase, "bury");

  // Friend disconnects mid-hand
  markDisconnected(room, 2, now);
  assert.equal(room.seats[2].connected, false);

  // Host enables bot takeover for Friend
  assert.equal(setBotTakeover(room, "h0", 2, true, now).ok, true);
  assert.equal(room.seats[2].botTakeover, true);

  // If dealer is seat 0 (Judy), bury; otherwise bots handle it
  if (room.match.hand.dealer === 0) {
    const b = chooseKittyBurial(room.match, 0, "normal");
    assert.equal(handleBury(room, "h0", b.map(c => c.id), now).ok, true);
  } else {
    now += 1000;
    tickRoom(room, now, rng);
  }
  assert.equal(room.match.phase, "playing");

  // Friend reconnects with same token -> reclaims seat and clears botTakeover
  const recon = joinRoom(room, "Friend", "h2", null, now);
  assert.equal(recon.ok, true);
  assert.equal(recon.reconnected, true);
  assert.equal(recon.seat, 2);
  assert.equal(room.seats[2].connected, true);
  assert.equal(room.seats[2].botTakeover, false);

  // Idle 24h expiry
  const exp = tickRoom(room, now + ROOM_IDLE_TTL_MS + 1000, rng);
  assert.equal(exp.expired, true);
});
