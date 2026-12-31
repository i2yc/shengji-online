import test from "node:test";
import assert from "node:assert/strict";

import {
  createDeck,
  makeCard,
  totalPoints,
  decomposeSuitCards,
  validateFollowSelection,
  evaluateTrickWinner,
  resolveThrow,
  lastTrickKittyMultiplier,
  getAvailableDeclarations,
  computeHandOutcome,
  createMatchState,
  startNewHand,
  dealOneCard,
  applyDeclaration,
  finalizeDeclarationAndGiveKitty,
  applyKittyBurial,
  executePlay,
} from "../src/engine/index.js";
import { chooseDeclaration, chooseKittyBurial, choosePlay } from "../src/ai/index.js";
import {
  createRoomState,
  joinRoom,
  markConnected,
  markDisconnected,
  updateSettings,
  fillEmptyWithBots,
  kickPlayer,
  setBotTakeover,
  startGame,
  tickRoom,
  getNextAlarmAt,
  sanitizeStateForSeat,
} from "../worker/src/roomLogic.js";

function seededRng(seed = 123456) {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

test("3-deck shoe has 162 unique cards and 300 total points", () => {
  const deck = createDeck(3);
  assert.equal(deck.length, 162);
  assert.equal(new Set(deck.map((c) => c.id)).size, 162);
  assert.equal(totalPoints(deck), 300);
});

test("3-deck pattern decomposition: triple and triple_tractor", () => {
  const tripleK = [makeCard("S", "K", 0), makeCard("S", "K", 1), makeCard("S", "K", 2)];
  const comps1 = decomposeSuitCards(tripleK, "2", "H");
  assert.equal(comps1.length, 1);
  assert.equal(comps1[0].type, "triple");

  const tripleTractor = [
    makeCard("S", "Q", 0), makeCard("S", "Q", 1), makeCard("S", "Q", 2),
    makeCard("S", "K", 0), makeCard("S", "K", 1), makeCard("S", "K", 2),
  ];
  const comps2 = decomposeSuitCards(tripleTractor, "2", "H");
  assert.equal(comps2.length, 1);
  assert.equal(comps2[0].type, "triple_tractor");
  assert.equal(comps2[0].length, 2);
  assert.equal(lastTrickKittyMultiplier(tripleK, "2", "H"), 8);
  assert.equal(lastTrickKittyMultiplier(tripleTractor, "2", "H"), 16);
});

test("3-deck follow-suit rules for triples and degradation to pair", () => {
  const leadTriple = [makeCard("S", "A", 0), makeCard("S", "A", 1), makeCard("S", "A", 2)];

  // Hand has a triple of 8s + singles -> must play the triple
  const handWithTriple = [
    makeCard("S", "8", 0), makeCard("S", "8", 1), makeCard("S", "8", 2),
    makeCard("S", "4", 0), makeCard("S", "5", 0), makeCard("S", "6", 0),
  ];
  const badFollow = validateFollowSelection(
    [makeCard("S", "4", 0), makeCard("S", "5", 0), makeCard("S", "6", 0)],
    handWithTriple,
    leadTriple,
    "2",
    "H"
  );
  assert.equal(badFollow.legal, false);
  assert.equal(badFollow.reasonKey, "err_must_follow_triple");

  const goodFollow = validateFollowSelection(
    [makeCard("S", "8", 0), makeCard("S", "8", 1), makeCard("S", "8", 2)],
    handWithTriple,
    leadTriple,
    "2",
    "H"
  );
  assert.equal(goodFollow.legal, true);

  // Hand has NO triple, but has a pair of 9s -> must include a pair
  const handWithPairOnly = [
    makeCard("S", "9", 0), makeCard("S", "9", 1),
    makeCard("S", "4", 0), makeCard("S", "5", 0), makeCard("S", "6", 0),
  ];
  const badDegrade = validateFollowSelection(
    [makeCard("S", "4", 0), makeCard("S", "5", 0), makeCard("S", "6", 0)],
    handWithPairOnly,
    leadTriple,
    "2",
    "H"
  );
  assert.equal(badDegrade.legal, false);
  assert.equal(badDegrade.reasonKey, "err_must_follow_pair");

  const goodDegrade = validateFollowSelection(
    [makeCard("S", "9", 0), makeCard("S", "9", 1), makeCard("S", "4", 0)],
    handWithPairOnly,
    leadTriple,
    "2",
    "H"
  );
  assert.equal(goodDegrade.legal, true);
});

test("3-deck comparison & trumping for triples", () => {
  const lead = {
    seat: 0,
    cards: [makeCard("S", "J", 0), makeCard("S", "J", 1), makeCard("S", "J", 2)],
  };
  const higherSide = {
    seat: 1,
    cards: [makeCard("S", "K", 0), makeCard("S", "K", 1), makeCard("S", "K", 2)],
  };
  // Pair + single trump cannot beat a triple!
  const nonTripleTrump = {
    seat: 2,
    cards: [makeCard("H", "A", 0), makeCard("H", "A", 1), makeCard("H", "K", 0)],
  };
  const tripleTrump = {
    seat: 3,
    cards: [makeCard("H", "5", 0), makeCard("H", "5", 1), makeCard("H", "5", 2)],
  };

  const res1 = evaluateTrickWinner([lead, higherSide, nonTripleTrump], "2", "H");
  assert.equal(res1.winnerSeat, 1);
  assert.equal(res1.trumped, false);

  const res2 = evaluateTrickWinner([lead, higherSide, nonTripleTrump, tripleTrump], "2", "H");
  assert.equal(res2.winnerSeat, 3);
  assert.equal(res2.trumped, true);
});

test("3-deck resolveThrow checks all 3 opponents in 6-player game", () => {
  const hands = Array.from({ length: 6 }, () => []);
  const throwCards = [
    makeCard("S", "K", 0), makeCard("S", "K", 1), makeCard("S", "K", 2),
    makeCard("S", "10", 0),
  ];
  hands[0] = [...throwCards];
  // Seat 5 is an opponent (5 % 2 !== 0 % 2) holding S-A -> beats the S-10 single
  hands[5] = [makeCard("S", "A", 0)];

  const res = resolveThrow(throwCards, 0, hands, "2", "H");
  assert.equal(res.valid, false);
  assert.equal(res.failed, true);
  assert.equal(res.finalCards.length, 1);
  assert.equal(res.finalCards[0].rank, "10");
});

test("3-deck declarations hierarchy: single < pair < triple < sj_pair < bj_pair < sj_triple < bj_triple", () => {
  const hand = [
    makeCard("S", "2", 0), makeCard("S", "2", 1), makeCard("S", "2", 2),
    makeCard("JOKER", "SJ", 0), makeCard("JOKER", "SJ", 1), makeCard("JOKER", "SJ", 2),
    makeCard("JOKER", "BJ", 0), makeCard("JOKER", "BJ", 1), makeCard("JOKER", "BJ", 2),
  ];
  const opts = getAvailableDeclarations(hand, "2", null, 0, 3);
  const byKind = new Map(opts.map((o) => [o.kind, o.strength]));
  assert.equal(byKind.get("single"), 1);
  assert.equal(byKind.get("pair"), 2);
  assert.equal(byKind.get("triple"), 3);
  assert.equal(byKind.get("sj_pair"), 4);
  assert.equal(byKind.get("bj_pair"), 5);
  assert.equal(byKind.get("sj_triple"), 6);
  assert.equal(byKind.get("bj_triple"), 7);

  // Overcalling pair (2) allows triple (3)
  const over = getAvailableDeclarations(hand, "2", { seat: 1, suit: "H", strength: 2 }, 0, 3);
  assert.ok(over.some((o) => o.kind === "triple" && o.strength === 3));
  assert.ok(!over.some((o) => o.kind === "pair"));
});

test("3-deck scoring thresholds (300 pts, 120 bank, 60 step) & 6-seat dealer rotation", () => {
  const base = {
    teamLevels: [0, 0],
    dealer: 4,
    kitty: [],
    lastTrickWinnerSeat: 0,
    lastTrickWinningCards: [makeCard("S", "A", 0)],
    levelRank: "2",
    trumpSuit: "H",
    numPlayers: 6,
    numDecks: 3,
  };
  const r0 = computeHandOutcome({ ...base, defenderTrickPoints: 0 });
  assert.equal(r0.dealerRetains, true);
  assert.equal(r0.levelsGained, 3);
  assert.equal(r0.nextDealer, 0); // (4 + 2) % 6

  const r55 = computeHandOutcome({ ...base, defenderTrickPoints: 55 });
  assert.equal(r55.dealerRetains, true);
  assert.equal(r55.levelsGained, 2);

  const r60 = computeHandOutcome({ ...base, defenderTrickPoints: 60 });
  assert.equal(r60.dealerRetains, true);
  assert.equal(r60.levelsGained, 1);

  const r120 = computeHandOutcome({ ...base, defenderTrickPoints: 120 });
  assert.equal(r120.dealerRetains, false);
  assert.equal(r120.levelsGained, 0);
  assert.equal(r120.nextDealer, 5); // (4 + 1) % 6

  const r180 = computeHandOutcome({ ...base, defenderTrickPoints: 180 });
  assert.equal(r180.dealerRetains, false);
  assert.equal(r180.levelsGained, 1);

  const r240 = computeHandOutcome({ ...base, defenderTrickPoints: 240 });
  assert.equal(r240.dealerRetains, false);
  assert.equal(r240.levelsGained, 2);
});

test("6-player room lifecycle: mode switch, 6 seats, kick, bot takeover, reconnect, anti-cheat", () => {
  let now = 1_000_000;
  const room = createRoomState("SIX6", "房主", "tok-host", now, 4);
  assert.equal(room.seats.length, 4);

  // Host switches 4 -> 6 in lobby
  assert.equal(updateSettings(room, "tok-host", { numPlayers: 6 }, now).ok, true);
  assert.equal(room.seats.length, 6);

  // Join 5 more humans
  const tokens = ["tok-host"];
  for (let i = 1; i < 6; i++) {
    const j = joinRoom(room, `玩家${i}`, `tok-${i}`, null, now);
    assert.equal(j.ok, true);
    assert.equal(j.seat, i);
    tokens.push(`tok-${i}`);
    markConnected(room, `tok-${i}`, now);
  }
  markConnected(room, "tok-host", now);

  // Cannot shrink 6 -> 4 while seats 4-5 have humans
  assert.equal(updateSettings(room, "tok-host", { numPlayers: 4 }, now).ok, false);

  // Kick seat 5 in lobby -> becomes empty
  assert.equal(kickPlayer(room, "tok-host", 5, now).ok, true);
  assert.equal(room.seats[5].type, "empty");

  // Fill remaining empty seat with bot & start game
  fillEmptyWithBots(room, "tok-host", now);
  assert.equal(room.seats[5].type, "bot");
  assert.equal(startGame(room, "tok-host", now).ok, true);

  // Disconnect seat 4, enable bot takeover, then reconnect seat 4
  markDisconnected(room, "tok-4", now);
  assert.equal(setBotTakeover(room, "tok-host", 4, true, now).ok, true);
  assert.equal(room.seats[4].botTakeover, true);
  markConnected(room, "tok-4", now);
  assert.equal(room.seats[4].connected, true);

  // Anti-cheat: seat 0 only sees own hand and handCounts of length 6
  const view0 = sanitizeStateForSeat(room, 0, now);
  assert.equal(view0.seats.length, 6);
  assert.equal(view0.match.numPlayers, 6);
  assert.equal(view0.match.numDecks, 3);
  assert.equal(view0.match.kittySize, 6);
  assert.equal(view0.match.hand.handCounts.length, 6);
  assert.equal(view0.match.hand.kitty, null);
});

test("Bot simulation: 30 full 6-player 3v3 hands across Easy/Normal/Hard without errors", () => {
  const diffs = ["easy", "normal", "hard"];
  for (let i = 0; i < 30; i++) {
    const rng = seededRng(9001 + i * 7919);
    const diff = diffs[i % 3];
    const allowThrows = i % 2 === 0;
    let m = createMatchState({ numPlayers: 6, difficulty: diff, allowThrows });
    m = startNewHand(m, rng);

    // Deal all 156 cards with bots declaring along the way
    for (let d = 0; d < 156; d++) {
      const { seat } = dealOneCard(m);
      if (d < 155) {
        const decl = chooseDeclaration(m, seat, diff, rng);
        if (decl) {
          const r = applyDeclaration(m, decl);
          assert.equal(r.ok, true);
        }
      }
    }
    assert.equal(m.phase, "declare_wait");
    for (let s = 0; s < 6; s++) {
      const decl = chooseDeclaration(m, s, diff, rng);
      if (decl) applyDeclaration(m, decl);
    }
    finalizeDeclarationAndGiveKitty(m);
    assert.equal(m.phase, "bury");
    assert.equal(m.hand.hands[m.hand.dealer].length, 32);

    const buried = chooseKittyBurial(m, m.hand.dealer, diff);
    assert.equal(buried.length, 6);
    assert.equal(applyKittyBurial(m, buried).ok, true);
    assert.equal(m.phase, "playing");

    let safety = 0;
    while (m.phase === "playing" && safety < 300) {
      safety++;
      const seat = m.hand.currentTurn;
      const play = choosePlay(m, seat, diff, rng);
      assert.ok(play && play.length > 0, `hand ${i} seat ${seat} returned empty play`);
      const res = executePlay(m, seat, play);
      assert.equal(res.ok, true, `hand ${i} seat ${seat} illegal play: ${res.reasonKey}`);
    }

    assert.ok(m.phase === "hand_summary" || m.phase === "match_over", `hand ${i} did not finish`);
    assert.ok(m.hand.outcome, `hand ${i} missing outcome`);
    assert.equal(m.hand.outcome.bankThreshold, 120);
    assert.equal(m.hand.hands.every((h) => h.length === 0), true);
  }
});

test("6-player roomLogic full bot-driven hand via tickRoom", () => {
  let now = 2_000_000;
  const rng = seededRng(4242);
  const room = createRoomState("BOT6", "房主", "tok-0", now, 6);
  // Make seat 0 also bot-covered by kicking? No, host stays human, let's set host disconnected + botTakeover via starting with 1 human & 5 bots
  // Actually test 6-player room where host plays manually using choosePlay / chooseKittyBurial while 5 bots run via tickRoom
  markConnected(room, "tok-0", now);
  fillEmptyWithBots(room, "tok-0", now);
  assert.equal(startGame(room, "tok-0", now).ok, true);

  let steps = 0;
  while (room.match.phase !== "hand_summary" && room.match.phase !== "match_over" && steps < 600) {
    steps++;
    const nextAt = getNextAlarmAt(room);
    now = Math.max(now + 10, nextAt);
    tickRoom(room, now, rng);

    const h = room.match.hand;
    if (room.match.phase === "bury" && h.dealer === 0) {
      const buried = chooseKittyBurial(room.match, 0, "normal");
      assert.equal(applyKittyBurial(room.match, buried).ok, true);
      room.timers.botActionAt = now + 100;
    } else if (room.match.phase === "playing" && room.timers.trickPauseUntil == null && h.currentTurn === 0) {
      const play = choosePlay(room.match, 0, "normal", rng);
      const res = executePlay(room.match, 0, play);
      assert.equal(res.ok, true);
      room.timers.botActionAt = now + 100;
    }
  }
  assert.ok(room.match.phase === "hand_summary" || room.match.phase === "match_over");
  assert.equal(room.match.hand.hands.every((c) => c.length === 0), true);
});
