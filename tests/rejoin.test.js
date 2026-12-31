import test from "node:test";
import assert from "node:assert/strict";
import * as R from "../worker/src/roomLogic.js";

function setup(phase) {
  let room = R.createRoomState("ABCD", "Judy", "host-token", 1000);
  R.markConnected(room, "host-token", 1000);
  R.pickSeat(room, "host-token", 2, 1001);
  R.joinRoom(room, "Alice", "alice-token", 0, 1002);
  if (phase === "game") {
    R.fillEmptyWithBots(room, "host-token", 1003);
    R.startGame(room, "host-token", 1004);
    R.tickRoom(room, 2000);
  }
  return room;
}

for (const phase of ["lobby", "game"]) {
  for (const mode of ["token", "nickname"]) {
    test(phase + ": host returns using " + mode + " with same seat, hand and host role", () => {
      let room = setup(phase);
      const before = R.sanitizeStateForSeat(room, 2, 2000);
      R.markDisconnected(room, 2, 2100);
      R.tickRoom(room, 2100 + 10 * 60 * 1000);
      room = JSON.parse(JSON.stringify(room));
      assert.equal(room.hostToken, "host-token");
      assert.equal(R.sanitizeStateForSeat(room, 0).isHost, false);

      const token = mode === "token" ? "host-token" : "unknown-token";
      const name = mode === "token" ? "" : " Judy ";
      const joined = R.joinRoom(room, name, token, null, 700000);
      assert.equal(joined.ok, true);
      assert.equal(joined.seat, 2);
      assert.equal(joined.token, "host-token");
      assert.equal(R.markConnected(room, joined.token, 700001), 2);
      const after = R.sanitizeStateForSeat(room, joined.seat, 700001);
      assert.equal(after.isHost, true);
      assert.equal(after.seats[2].connected, true);
      assert.deepEqual(after.match?.hand?.myHand, before.match?.hand?.myHand);
      assert.equal(room.seats.filter(s => s.type === "human").length, 2);
    });
  }

  test(phase + ": online nickname cannot be reclaimed; returning guest keeps own seat", () => {
    const room = setup(phase);
    assert.deepEqual(R.joinRoom(room, "judy", "stranger", null, 2100),
      { ok: false, error: "nickname_online" });
    R.markDisconnected(room, 0, 2101);
    const joined = R.joinRoom(room, "ALICE", "stranger", null, 2102);
    assert.equal(joined.seat, 0);
    assert.equal(joined.token, "alice-token");
    assert.equal(R.sanitizeStateForSeat(room, 0).isHost, false);
  });
}

test("other players can cover offline seats only while host is away, without becoming host", () => {
  const room = setup("game");
  assert.equal(R.setBotTakeover(room, "alice-token", 2, true, 2100).ok, false);
  R.markDisconnected(room, 2, 2101);
  assert.equal(R.updateSettings(room, "alice-token", { allowThrows: false }, 2102).ok, false);
  assert.equal(R.setBotTakeover(room, "alice-token", 2, true, 2103).ok, true);
  assert.equal(room.seats[2].botTakeover, true);
  assert.equal(room.hostToken, "host-token");
  R.markConnected(room, "host-token", 2104);
  assert.equal(room.seats[2].botTakeover, false);
  assert.equal(R.sanitizeStateForSeat(room, 2).isHost, true);
});
