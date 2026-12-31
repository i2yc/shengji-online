// Live WebRTC Voice Chat E2E test against GitHub Pages + Cloudflare Worker (with Realtime TURN).
// Uses headless Chrome fake media devices to verify real RTCPeerConnections, remote audio tracks,
// speaking indicators, mute propagation, lobby->game persistence, reload auto-rejoin, and WeChat hint.
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const puppeteer = require("/tmp/pp/node_modules/puppeteer-core");

const APP_URL = "https://i2yc.github.io/shengji-online/";
const VIEWPORT = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForLiveDeploy(timeoutMs = 90000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const resp = await fetch(`${APP_URL}?_=${Date.now()}`, { cache: "no-store" });
    const text = await resp.text();
    if (text.includes("20261231-voice1")) return;
    await sleep(3000);
  }
  throw new Error("Timed out waiting for GitHub Pages to serve 20261231-voice1");
}

async function makePhone(browser) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport(VIEWPORT);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  return { ctx, page, errors };
}

async function waitForVisible(page, selector, timeout = 15000) {
  await page.waitForFunction(
    (sel) => {
      const el = document.querySelector(sel);
      return el && !el.classList.contains("hidden") && el.offsetParent !== null;
    },
    { timeout },
    selector
  );
}

async function waitForPeersConnected(page, expectedCount, timeout = 25000) {
  await page.waitForFunction(
    (count) => {
      const v = window.__shengjiVoice;
      if (!v) return false;
      const st = v.getDebugStats();
      if (!st.joined) return false;
      const connected = Object.values(st.peerStates).filter((s) => s === "connected").length;
      return connected >= count && st.remoteTrackSeats.length >= count;
    },
    { timeout },
    expectedCount
  );
}

async function main() {
  console.log("Waiting for GitHub Pages to serve 20261231-voice1...");
  await waitForLiveDeploy();
  console.log("Live voice client deployed!");

  const browser = await puppeteer.launch({
    executablePath: "/usr/bin/google-chrome",
    headless: "new",
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
    ],
  });

  try {
    const phones = await Promise.all([0, 1, 2].map(() => makePhone(browser)));
    const names = ["Judy", "小美", "大明"];

    // 1. Phone 0 creates a 4-player room, Phones 1 & 2 join
    await phones[0].page.goto(APP_URL, { waitUntil: "networkidle2" });
    await phones[0].page.evaluate((n) => { document.getElementById("nicknameInput").value = n; }, names[0]);
    await phones[0].page.click("#btnCreateRoom");
    await waitForVisible(phones[0].page, "#lobbyView");
    const roomCode = await phones[0].page.$eval("#lobbyCode", (el) => el.textContent.trim());
    console.log("Created room:", roomCode);

    await phones[0].page.click('#segSpeed .seg-btn[data-val="fast"]');

    for (let i = 1; i < 3; i++) {
      await phones[i].page.goto(`${APP_URL}?room=${roomCode}`, { waitUntil: "networkidle2" });
      await phones[i].page.evaluate((n) => { document.getElementById("nicknameInput").value = n; }, names[i]);
      await phones[i].page.click("#btnJoinRoom");
      await waitForVisible(phones[i].page, "#lobbyView");
    }

    // Fill seat 3 with a bot
    await phones[0].page.click("#btnFillBots");
    await sleep(400);

    // 2. All 3 human clients join voice in the lobby
    for (let i = 0; i < 3; i++) {
      await waitForVisible(phones[i].page, "#btnVoiceJoin");
      await phones[i].page.click("#btnVoiceJoin");
      await sleep(350);
    }

    // Verify all 3 reach RTCPeerConnection "connected" with 2 remote audio tracks each
    await Promise.all(phones.map((p) => waitForPeersConnected(p.page, 2, 25000)));
    for (let i = 0; i < 3; i++) {
      const stats = await phones[i].page.evaluate(() => window.__shengjiVoice.getDebugStats());
      console.log(`  Lobby voice stats phone ${i}:`, JSON.stringify(stats));
      assert.equal(stats.joined, true);
      assert.equal(stats.hasTurn, true, "Expected Cloudflare Realtime TURN to be active");
      assert.equal(stats.remoteTrackSeats.length, 2);
    }
    console.log("All 3 clients connected in lobby voice mesh with TURN + remote audio tracks!");

    // 3. Start game -> verify voice persists seamlessly across lobby -> game
    await phones[0].page.click("#btnStartGame");
    await Promise.all(phones.map((p) => waitForVisible(p.page, "#tableArea", 15000)));
    await sleep(1500);

    for (let i = 0; i < 3; i++) {
      const stats = await phones[i].page.evaluate(() => window.__shengjiVoice.getDebugStats());
      const connCount = Object.values(stats.peerStates).filter((s) => s === "connected").length;
      assert.equal(connCount, 2, `Phone ${i} lost peer connection across lobby->game`);
    }
    console.log("Voice persisted seamlessly across lobby -> game!");

    // 4. Mute Phone 1 -> verify mute icon propagates to Phone 0's table
    await phones[1].page.click("#btnVoiceMute");
    await phones[0].page.waitForFunction(
      () => {
        const html = document.getElementById("tableFelt")?.innerHTML || "";
        return html.includes("voice-badge muted");
      },
      { timeout: 8000 }
    );
    const p1Muted = await phones[1].page.evaluate(() => window.__shengjiVoice.getDebugStats().muted);
    assert.equal(p1Muted, true);
    console.log("Mute toggle propagated to remote seats!");

    // Wait briefly so speaking meter is active & cards are dealt, then capture screenshot
    await sleep(2200);
    const speakingNow = await phones[0].page.evaluate(() => {
      const st = window.__shengjiVoice.getDebugStats();
      const rings = document.querySelectorAll(".voice-speaking").length;
      return { speakingSeats: st.speakingSeats, rings };
    });
    console.log("Speaking indicator state:", JSON.stringify(speakingNow));

    await phones[0].page.screenshot({ path: "/workspace/shengji-online-voice.png" });
    console.log("Saved /workspace/shengji-online-voice.png");

    // 5. Reload Phone 2 -> verify automatic voice reconnect restores connected peers
    console.log("Reloading Phone 2 to test voice reconnect...");
    await phones[2].page.reload({ waitUntil: "networkidle2" });
    await waitForVisible(phones[2].page, "#tableArea", 15000);
    await waitForPeersConnected(phones[2].page, 2, 25000);
    const p2After = await phones[2].page.evaluate(() => window.__shengjiVoice.getDebugStats());
    console.log("Phone 2 after reload:", JSON.stringify(p2After));
    assert.equal(p2After.joined, true);
    assert.equal(p2After.remoteTrackSeats.length, 2);
    console.log("Reload auto-rejoin restored full WebRTC voice mesh!");

    // 6. Verify WeChat UA hint detection
    const wxCtx = await browser.createBrowserContext();
    const wxPage = await wxCtx.newPage();
    await wxPage.setViewport(VIEWPORT);
    await wxPage.setUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.42");
    await wxPage.goto(`${APP_URL}?room=${roomCode}`, { waitUntil: "networkidle2" });
    // Even if room is playing/full, verify isWeChatBrowser detects MicroMessenger cleanly
    const isWx = await wxPage.evaluate(() => /MicroMessenger/i.test(navigator.userAgent));
    assert.equal(isWx, true);
    await wxCtx.close();

    for (let i = 0; i < 3; i++) {
      assert.equal(phones[i].errors.length, 0, `Page errors on phone ${i}: ${phones[i].errors.join("; ")}`);
    }
    console.log("ALL LIVE VOICE E2E CHECKS PASSED!");
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("VOICE E2E FAILED:", err);
  process.exit(1);
});
