// Live browser regression test for host identity across leaving and returning.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const puppeteer = require(process.env.PUPPETEER_PATH || "/tmp/pp/node_modules/puppeteer-core");

const APP_URL = process.env.APP_URL || "https://i2yc.github.io/shengji-online/";
const VIEWPORT = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const errors = [];

async function open(ctx, url = APP_URL) {
  const page = await ctx.newPage();
  await page.setViewport(VIEWPORT);
  page.on("pageerror", e => errors.push(e.message));
  await page.evaluateOnNewDocument(() => {
    const Native = window.WebSocket;
    window.latestRoomState = null;
    window.WebSocket = class extends Native {
      constructor(...args) {
        super(...args);
        this.addEventListener("message", ev => {
          try {
            const data = JSON.parse(ev.data);
            if (data.type === "state") window.latestRoomState = data;
          } catch {}
        });
      }
    };
  });
  await page.goto(url, { waitUntil: "networkidle2" });
  return page;
}

const state = page => page.evaluate(() => window.latestRoomState);

async function waitReturned(page, code) {
  await page.waitForFunction(code => {
    const s = window.latestRoomState;
    return s && s.code === code && s.seats[s.mySeat]?.connected &&
      document.getElementById("entryView").classList.contains("hidden");
  }, { timeout: 15000 }, code);
}

const ids = s => (s.match?.hand?.myHand || []).map(c => c.id).sort();

async function leave(page, phase) {
  if (phase === "lobby") await page.click("#btnLeaveLobby");
  else {
    await page.click("#roomChip");
    await page.click("#modalLeaveBtn");
  }
  await page.waitForFunction(() => !document.getElementById("entryView").classList.contains("hidden"));
}

async function expectOffline(friend, seat) {
  await friend.waitForFunction(seat => window.latestRoomState?.seats[seat]?.connected === false,
    { timeout: 15000 }, seat);
  const s = await state(friend);
  assert.equal(s.isHost, false, "friend must not become host");
  assert.equal(s.seats[seat].isHost, true, "offline host remains host");
}

async function main() {
  const browser = await puppeteer.launch({
    executablePath: "/usr/bin/google-chrome", headless: "new",
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });
  try {
    const ctx = await browser.createBrowserContext();
    let host = await open(ctx);
    await host.evaluate(() => document.getElementById("nicknameInput").value = "Judy");
    await host.click("#btnCreateRoom");
    await host.waitForFunction(() => !!window.latestRoomState, { timeout: 15000 });
    const code = (await state(host)).code;
    const link = APP_URL + "?room=" + code;
    assert.equal(new URL(host.url()).searchParams.get("room"), code);

    // Move away from the default seat to prove that the original seat is restored.
    await host.click('.seat-card[data-seat="2"]');
    await host.waitForFunction(() => window.latestRoomState?.mySeat === 2);

    const friendCtx = await browser.createBrowserContext();
    const friend = await open(friendCtx, link);
    await friend.evaluate(() => document.getElementById("nicknameInput").value = "Friend");
    await friend.click("#btnJoinRoom");
    await waitReturned(friend, code);
    await friend.waitForFunction(() => window.latestRoomState?.mySeat === 0);
    assert.equal(new URL(friend.url()).searchParams.get("room"), code);

    let reclaimCtx = null;

    async function checkScenario(phase, scenario) {
      const before = await state(host);
      if (scenario === "reload") {
        await host.reload({ waitUntil: "networkidle2" });
      } else {
        await leave(host, phase);
        await expectOffline(friend, 2);

        if (scenario === "nickname fallback") {
          reclaimCtx = await browser.createBrowserContext();
          await host.close();
          host = await open(reclaimCtx, link);
          assert.equal(await host.evaluate(() => localStorage.getItem("shengji_online_tokens_v1")), null);
          await host.evaluate(() => document.getElementById("nicknameInput").value = "Judy");
          await host.click("#btnJoinRoom");
        } else {
          // Close the tab and open a new one in the same browser.
          await host.close();
          host = await open(ctx, scenario === "link" ? link : APP_URL);
          if (scenario === "root") {
            assert.equal((await host.$eval("#btnReturnRoom", e => e.textContent)).trim(), "回到房间 " + code);
            await host.click("#btnReturnRoom");
          } else if (scenario === "code") {
            await host.evaluate(code => {
              document.getElementById("nicknameInput").value = "Judy";
              document.getElementById("roomCodeInput").value = code.toLowerCase();
            }, code);
            await host.click("#btnJoinRoom");
          }
        }
      }
      await waitReturned(host, code);
      const after = await state(host);
      assert.equal(new URL(host.url()).searchParams.get("room"), code);
      assert.equal(after.mySeat, 2, phase + " " + scenario + ": seat");
      assert.equal(after.isHost, true, phase + " " + scenario + ": host");
      assert.equal(after.seats[2].name, "Judy");
      assert.equal(after.seats.filter(s => s.type === "human").length, 2, "no duplicate player");
      assert.deepEqual(ids(after), ids(before), phase + " " + scenario + ": hand");
      if (phase === "lobby") {
        assert.equal(await host.$eval("#btnStartGame", e => !e.classList.contains("hidden")), true);
      }
      console.log("PASS " + phase + ": " + scenario);
    }

    for (const scenario of ["link", "root", "code", "reload"]) await checkScenario("lobby", scenario);

    await host.click("#btnFillBots");
    await host.click('#segSpeed .seg-btn[data-val="fast"]');
    await host.click("#btnStartGame");

    // Reach a stable mid-game state where the host must act.
    const deadline = Date.now() + 90000;
    let stable = false;
    while (Date.now() < deadline) {
      const s = await state(host);
      const m = s.match;
      if (m && s.timers.trickPauseRemainingMs === 0) {
        if ((m.phase === "bury" && m.hand.dealer === 2) ||
            (m.phase === "playing" && m.hand.currentTurn === 2)) {
          stable = true;
          break;
        }
      }
      for (const page of [host, friend]) {
        await page.evaluate(() => {
          const s = window.latestRoomState;
          const m = s?.match;
          if (!m) return;
          const click = sel => {
            const b = document.querySelector(sel);
            if (b && !b.disabled) b.click();
          };
          // Leave the host's own turn untouched.
          if (s.mySeat === 2 && ((m.phase === "bury" && m.hand.dealer === 2) ||
              (m.phase === "playing" && m.hand.currentTurn === 2 && s.timers.trickPauseRemainingMs === 0))) return;
          if (!document.getElementById("declareBar").classList.contains("hidden")) {
            const d = s.mySeat === 2 && !m.hand.declaration
              ? document.querySelector("#declareBar button.act-declare") : null;
            (d || document.getElementById("btnPassDeclare"))?.click();
          } else if (document.getElementById("btnContinueTrick")) {
            click("#btnContinueTrick");
          } else if (document.getElementById("btnBuryConfirm")) {
            const cards = [...document.querySelectorAll("#handRows .pcard")];
            for (let i = 0; i < 8; i++) {
              const c = [...document.querySelectorAll("#handRows .pcard")];
              const card = c[i];
              if (!card.classList.contains("selected")) card.click();
            }
            if (cards.length) click("#btnBuryConfirm");
          } else if (document.getElementById("btnPlayCards")) {
            click("#btnHint");
            click("#btnPlayCards");
          }
        });
      }
      await sleep(250);
    }
    assert.equal(stable, true, "reached host's turn mid-game");
    console.log("Mid-game phase:", (await state(host)).match.phase);

    for (const scenario of ["link", "root", "code", "reload", "nickname fallback"]) {
      await checkScenario("game", scenario);
    }

    // The original browser moves to the fresh one; switch back via its saved token.
    await host.close();
    await expectOffline(friend, 2);
    host = await open(ctx, link);
    await waitReturned(host, code);
    assert.equal((await state(host)).isHost, true);
    assert.equal((await state(host)).mySeat, 2);
    console.log("PASS original device still returns after cross-browser recovery");

    // Lobby recovery in a fresh room, with no stored token.
    await leave(host, "game");
    await host.evaluate(() => document.getElementById("nicknameInput").value = "Judy");
    await host.click("#btnCreateRoom");
    await host.waitForFunction(code => window.latestRoomState && window.latestRoomState.code !== code,
      { timeout: 15000 }, code);
    const lobbyCode = (await state(host)).code;
    await leave(host, "lobby");
    await sleep(800);
    const freshCtx = await browser.createBrowserContext();
    const fresh = await open(freshCtx);
    await fresh.evaluate(code => {
      document.getElementById("nicknameInput").value = "Judy";
      document.getElementById("roomCodeInput").value = code;
    }, lobbyCode);
    await fresh.click("#btnJoinRoom");
    await waitReturned(fresh, lobbyCode);
    const restored = await state(fresh);
    assert.equal(restored.mySeat, 0);
    assert.equal(restored.isHost, true);
    assert.equal(restored.seats.filter(s => s.type === "human").length, 1);
    console.log("PASS lobby: nickname fallback");

    assert.deepEqual(errors, []);
    console.log("All rejoin browser tests passed.");
  } finally {
    await browser.close();
  }
}
main().catch(e => { console.error(e); process.exit(1); });
