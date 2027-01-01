import test from "node:test";
import assert from "node:assert/strict";
import * as R from "../worker/src/roomLogic.js";
import * as Bot from "../src/ai/bot.js";
import * as P from "../src/ai/pimc.js";
import * as E from "../src/engine/index.js";

function makeRng(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
}
function rng01(seed) {
  const next = makeRng(seed);
  return () => (next() >>> 0) / 4294967296;
}
const ids = (cards) => cards.map((c) => c.id).sort();

function deal(n, rng, allowThrows = true) {
  const m = E.startNewHand(E.createMatchState({ numPlayers: n, difficulty: "hard", allowThrows }), rng);
  while (m.hand.dealIndex < m.dealTotal) E.dealOneCard(m);
  for (let s = 0; s < n; s++) {
    const c = Bot.chooseDeclaration(m, s, "hard", rng);
    if (c) E.applyDeclaration(m, c);
  }
  E.finalizeDeclarationAndGiveKitty(m);
  return m;
}

for (const n of [4, 6]) {
  test("deterministic Worker search matches full search: " + n + "P", () => {
    const rng = rng01(812 + n);
    const m = deal(n, rng);
    const original = performance.now;
    try {
      // Cloudflare freezes the clock during synchronous execution.
      performance.now = () => 1000;
      const options = R.getOnlineHardSearchOptions(m, true);
      assert.ok(options.maxSamples <= 4);
      assert.ok(options.maxCandidates <= 3);
      assert.ok(options.burialHorizon <= 4);
      const full = Bot.createHardBurialSearch(m, m.hand.dealer, rng01(4), options);
      const part = Bot.createHardBurialSearch(m, m.hand.dealer, rng01(4), options);
      P.stepSearch(full, 1e9);
      let steps = 0;
      while (!part.done && steps++ < 100) {
        P.stepSearchWork(part, 42);
        assert.ok(part.lastWorkUnits < 42 + 40, "bounded burial step: " + part.lastWorkUnits);
      }
      if (full.cands?.length > 1) assert.ok(steps > 1);
      assert.equal(part.done, true);
      assert.deepEqual(Array.from(part.totals || []), Array.from(full.totals || []));
      assert.deepEqual(ids(P.finishSearch(part)), ids(P.finishSearch(full)));
      E.applyKittyBurial(m, P.finishSearch(part));

      while (m.phase === "playing") {
        const seat = m.hand.currentTurn;
        const opts = { ...R.getOnlineHardSearchOptions(m), maxSamples: 2 };
        assert.equal(opts.endgameCards, 6);
        const a = Bot.createHardPlaySearch(m, seat, rng01(7), opts);
        const b = Bot.createHardPlaySearch(m, seat, rng01(7), opts);
        P.stepSearch(a, 1e9);
        let count = 0;
        while (!b.done && count++ < 100) {
          P.stepSearchWork(b, 32);
          assert.ok(b.lastWorkUnits < 32 + 40);
        }
        assert.equal(b.done, true);
        assert.deepEqual(Array.from(b.totals || []), Array.from(a.totals || []));
        const cards = P.finishSearch(b);
        assert.equal(E.executePlay(m, seat, cards).ok, true);
      }
    } finally {
      performance.now = original;
    }
  });

  test("Hard Worker room completes a hand with a frozen clock and survives lost search state: " + n + "P", () => {
    let now = 1000000;
    const rng = rng01(900 + n);
    let room = R.createRoomState("TEST", "host", "tok", now, n);
    R.markConnected(room, "tok", now);
    room.settings.difficulty = "hard";
    room.settings.allowThrows = n === 4;
    R.fillEmptyWithBots(room, "tok", now);
    assert.equal(R.startGame(room, "tok", now, rng).ok, true);
    room.seats[0].type = "bot";

    const original = performance.now;
    let restored = false;
    try {
      performance.now = () => 1000;
      let ticks = 0;
      while (!["hand_summary", "match_over"].includes(room.match.phase) && ticks++ < 2000) {
        const next = R.getNextAlarmAt(room);
        assert.ok(next >= now);
        now = Math.max(now + 1, next);
        const before = room.timers.botCommitAt;
        const seq = room.eventSeq;
        const paused = room.timers.trickPauseUntil != null;
        const res = R.tickRoom(room, now, rng);
        const event = room.eventSeq !== seq ? room.lastEvent?.type : null;
        if (before != null && ["play", "kitty_buried"].includes(event)) {
          assert.equal(paused, false, "Hard bot must not play during a trick pause");
          assert.ok(now >= before, "Hard bot must respect the normal thinking delay");
        }
        if (!restored && room.match.phase === "playing" && !res.changed) {
          room = JSON.parse(JSON.stringify(room));
          restored = true;
        }
      }
      assert.ok(["hand_summary", "match_over"].includes(room.match.phase));
      assert.equal(restored, true);
      assert.ok(room.match.hand.hands.every((h) => h.length === 0));
    } finally {
      performance.now = original;
    }
  });
}
