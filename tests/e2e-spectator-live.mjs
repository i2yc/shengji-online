// Live spectator E2E: 2 humans + 2 bots play, 2 spectators watch mid-game.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const puppeteer = require("/tmp/pp/node_modules/puppeteer-core");

const APP_URL = "https://i2yc.github.io/shengji-online/";
const VIEWPORT = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitDeploy() {
  for (let i = 0; i < 40; i++) {
    const t = await (await fetch(APP_URL + "?_=" + Date.now(), { cache: "no-store" })).text();
    if (t.includes("20261231-name1")) return;
    await sleep(3000);
  }
  throw new Error("deploy not live");
}

async function makePhone(browser, capture = false) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport(VIEWPORT);
  const errors = [];
  const frames = [];
  page.on("pageerror", (e) => errors.push(e.message));
  if (capture) {
    const cdp = await page.target().createCDPSession();
    await cdp.send("Network.enable");
    cdp.on("Network.webSocketFrameReceived", (e) => frames.push(e.response.payloadData));
  }
  return { ctx, page, errors, frames };
}

async function visible(page, sel, timeout = 15000) {
  await page.waitForFunction((s) => { const e = document.querySelector(s); return e && !e.classList.contains("hidden") && e.offsetParent !== null; }, { timeout }, sel);
}

async function drive(page) {
  await page.evaluate(() => {
    const passBtn = document.querySelector("#declareBar .act-secondary");
    if (passBtn && !document.getElementById("declareBar").classList.contains("hidden")) { passBtn.click(); return; }
    const buryBtn = document.getElementById("btnBuryConfirm");
    if (buryBtn) {
      const selected = document.querySelectorAll("#handRows .pcard.selected").length;
      const cards = Array.from(document.querySelectorAll("#handRows .pcard:not(.selected)"));
      for (let k = 0; k < 8 - selected && k < cards.length; k++) cards[cards.length - 1 - k].click();
      const b2 = document.getElementById("btnBuryConfirm");
      if (b2 && !b2.disabled) b2.click();
      return;
    }
    const btns = Array.from(document.querySelectorAll("#actionButtons button"));
    const cont = btns.find((b) => b.textContent.includes("继续") || b.textContent.includes("Continue"));
    if (cont && !cont.disabled) { cont.click(); return; }
    const hint = btns.find((b) => b.textContent.includes("提示") || b.textContent.includes("Hint"));
    const play = btns.find((b) => b.textContent.includes("出牌") || b.textContent.includes("Play"));
    if (hint && play && !hint.disabled) {
      if (play.disabled) hint.click();
      const p2 = Array.from(document.querySelectorAll("#actionButtons button")).find((b) => b.textContent.includes("出牌") || b.textContent.includes("Play"));
      if (p2 && !p2.disabled) p2.click();
    }
  });
}

function playedSignature(page) {
  return page.evaluate(() => [0, 1, 2, 3, 4, 5].map((v) => document.getElementById("vslot" + v)?.querySelectorAll(".mini-card").length || 0).join(",") + "|" + (document.getElementById("statusBanner")?.textContent || ""));
}

async function main() {
  await waitDeploy();
  const browser = await puppeteer.launch({
    executablePath: "/usr/bin/google-chrome",
    headless: "new",
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
  });
  try {
    const host = await makePhone(browser);
    const p2 = await makePhone(browser);
    const w1 = await makePhone(browser, true);
    const w2 = await makePhone(browser, true);

    await host.page.goto(APP_URL, { waitUntil: "networkidle2" });
    await host.page.evaluate(() => { document.getElementById("nicknameInput").value = "Judy"; });
    await host.page.click("#btnCreateRoom");
    await visible(host.page, "#lobbyView");
    const code = await host.page.$eval("#lobbyCode", (e) => e.textContent.trim());
    await host.page.click('#segSpeed .seg-btn[data-val="fast"]');
    console.log("room", code);

    await p2.page.goto(APP_URL + "?room=" + code, { waitUntil: "networkidle2" });
    await p2.page.evaluate(() => { document.getElementById("nicknameInput").value = "小美"; });
    await p2.page.click("#btnJoinRoom");
    await visible(p2.page, "#lobbyView");
    await host.page.click("#btnFillBots");
    await sleep(400);
    await host.page.click("#btnStartGame");
    await visible(host.page, "#tableArea");
    await visible(p2.page, "#tableArea");
    console.log("game started with 2 humans + 2 bots");

    // Spectators join mid-game via invite link + Watch button
    for (const [w, name] of [[w1, "小王"], [w2, "阿明"]]) {
      await w.page.goto(APP_URL + "?room=" + code, { waitUntil: "networkidle2" });
      await w.page.evaluate((n) => { document.getElementById("nicknameInput").value = n; }, name);
      await w.page.click("#btnWatchRoom");
      await visible(w.page, "#tableArea", 15000);
    }
    console.log("2 spectators joined mid-game and see the table");

    // Drive players until some cards are on the table; check spectators update live
    const before = await playedSignature(w1.page);
    let sawPlays = false;
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline && !sawPlays) {
      await drive(host.page);
      await drive(p2.page);
      await sleep(300);
      const sig = await w1.page.evaluate(() => [0, 1, 2, 3].reduce((n, v) => n + (document.getElementById("vslot" + v)?.querySelectorAll(".mini-card").length || 0), 0));
      if (sig >= 2) sawPlays = true;
    }
    assert.ok(sawPlays, "spectator never saw played cards");
    const after = await playedSignature(w1.page);
    console.log("spectator view changed:", before !== after, "|", after);

    // Spectator has no hand cards rendered and no action buttons for playing
    const specHand = await w1.page.$$eval("#handRows .pcard", (els) => els.length);
    assert.equal(specHand, 0, "spectator rendered hand cards");
    const playBtns = await w1.page.evaluate(() => Array.from(document.querySelectorAll("#actionButtons button")).map((b) => b.textContent).join("|"));
    assert.ok(!playBtns.includes("出牌"), "spectator sees play button: " + playBtns);

    // Inspect WS messages received by spectators
    let stateCount = 0;
    for (const w of [w1, w2]) {
      for (const f of w.frames) {
        let msg;
        try { msg = JSON.parse(f); } catch { continue; }
        if (msg.type !== "state") continue;
        stateCount++;
        assert.equal(msg.isSpectator, true);
        const h = msg.match && msg.match.hand;
        if (h) {
          assert.deepEqual(h.myHand, [], "spectator received hand cards");
          const phase = msg.match.phase;
          if (phase !== "hand_summary" && phase !== "match_over") assert.equal(h.kitty, null, "spectator received kitty during play");
          assert.equal("hands" in h, false);
          assert.equal("dealDeck" in h, false);
        }
        assert.equal(f.includes("dealDeck"), false);
      }
    }
    assert.ok(stateCount > 5, "expected spectator state messages, got " + stateCount);
    console.log("inspected", stateCount, "spectator state messages: no hands, no kitty during play");

    // Perspective rotation
    const nameBefore = await w1.page.$eval("#vname2", (e) => e.textContent);
    await w1.page.click("#btnSpectatorRotate");
    await sleep(300);
    const nameAfter = await w1.page.$eval("#vname2", (e) => e.textContent);
    console.log("rotate:", nameBefore, "->", nameAfter);

    // Spectator list visible to host
    const chip = await host.page.$eval("#spectatorChip", (e) => e.textContent + "|" + e.classList.contains("hidden"));
    console.log("host spectator chip:", chip);
    assert.ok(chip.startsWith("👀 2"));

    // Voice: host + both spectators join voice
    for (const p of [host, w1, w2]) {
      await p.page.click("#btnVoiceJoin");
      await sleep(500);
    }
    for (const [label, p, expected] of [["host", host, 2], ["w1", w1, 2], ["w2", w2, 2]]) {
      await p.page.waitForFunction((n) => {
        const st = window.__shengjiVoice.getDebugStats();
        return st.joined && Object.values(st.peerStates).filter((s) => s === "connected").length >= n && st.remoteTrackSeats.length >= n;
      }, { timeout: 30000 }, expected);
      const st = await p.page.evaluate(() => window.__shengjiVoice.getDebugStats());
      console.log(label, "voice:", JSON.stringify(st.peerStates), "remote", JSON.stringify(st.remoteTrackSeats));
    }

    // Host mutes spectator 小王 via room menu
    await host.page.click("#spectatorChip");
    await sleep(400);
    const muted = await host.page.evaluate(() => {
      const chips = Array.from(document.querySelectorAll("#modalSpectatorList .spectator-chip"));
      const c = chips.find((x) => x.textContent.includes("小王"));
      const btn = c && c.querySelector(".spec-mute-btn");
      if (btn) { btn.click(); return true; }
      return chips.map((x) => x.textContent).join(" / ");
    });
    assert.equal(muted, true, "mute button not found: " + muted);
    await w1.page.waitForFunction(() => window.__shengjiVoice.hostSilencedMe === true, { timeout: 10000 });
    await host.page.waitForFunction(() => {
      const v = window.__shengjiVoice;
      for (const [id, e] of v.peers.entries()) if (id >= 100 && e.silencedByHost) return e.remoteTrack ? e.remoteTrack.enabled === false : true;
      return false;
    }, { timeout: 10000 });
    console.log("host muted spectator: spectator silenced locally and host dropped incoming track");
    await host.page.evaluate(() => document.getElementById("modalClose")?.click());
    await sleep(500);

    await w1.page.screenshot({ path: "/workspace/shengji-online-spectator.png" });
    console.log("saved /workspace/shengji-online-spectator.png");

    // Spectator reconnect after reload keeps spectator role
    await w2.page.reload({ waitUntil: "networkidle2" });
    await visible(w2.page, "#tableArea", 15000);
    const stillSpec = await w2.page.evaluate(() => !!document.getElementById("btnSpectatorRotate"));
    assert.equal(stillSpec, true, "spectator did not resume as spectator after reload");
    console.log("spectator reload resumed spectator view");

    // Host removes spectator 阿明
    await host.page.click("#spectatorChip");
    await sleep(300);
    await host.page.evaluate(() => {
      const c = Array.from(document.querySelectorAll("#modalSpectatorList .spectator-chip")).find((x) => x.textContent.includes("阿明"));
      c.querySelector(".spec-kick-btn").click();
    });
    await w2.page.waitForFunction(() => !document.getElementById("entryView").classList.contains("hidden"), { timeout: 10000 });
    const notice = await w2.page.evaluate(() => document.getElementById("removedNotice")?.textContent || "");
    console.log("kicked spectator notice:", notice);
    assert.ok(notice.includes("移出") || notice.includes("removed"));

    for (const p of [host, p2, w1, w2]) assert.equal(p.errors.length, 0, p.errors.join("; "));
    console.log("SPECTATOR LIVE E2E PASSED");
  } finally {
    await browser.close();
  }
}
main().catch((e) => { console.error("FAILED", e); process.exit(1); });
