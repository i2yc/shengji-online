// WebKit (Safari engine) <-> Chromium live voice test.
// WebKit uses ?fakeMic=1 (synthesized oscillator mic) because headless WebKit denies getUserMedia.
import { webkit, chromium, devices } from "/workspace/pw-webkit/node_modules/playwright/index.mjs";
import assert from "node:assert/strict";

const APP_URL = "https://i2yc.github.io/shengji-online/";
const TAG = process.env.DEPLOY_TAG || "20261231-voice2";
const CHROME_HOST = process.env.CHROME_HOST === "1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitDeploy() {
  for (let i = 0; i < 40; i++) {
    const t = await (await fetch(APP_URL + "?_=" + Date.now(), { cache: "no-store" })).text();
    if (t.includes(TAG)) return;
    await sleep(3000);
  }
  throw new Error("deploy not live: " + TAG);
}

async function diag(page) {
  return page.evaluate(async () => {
    const v = window.__shengjiVoice;
    const out = { stats: v.getDebugStats(), peers: {} };
    for (const [seat, e] of v.peers.entries()) {
      const pc = e.pc;
      const info = {
        conn: pc.connectionState,
        ontrack: e.ontrackFired,
        role: e.isOfferer ? "offer" : "answer",
        transceivers: pc.getTransceivers().map((t) => t.direction + "/" + t.currentDirection),
        track: e.remoteTrack ? e.remoteTrack.readyState + (e.remoteTrack.muted ? "/muted" : "/unmuted") : null,
        el: e.audioEl ? { paused: e.audioEl.paused, muted: e.audioEl.muted, ready: e.audioEl.readyState, inDom: e.audioEl.isConnected } : null,
        webFallback: !!e.webAudioActive,
        level: e.level,
        speaking: e.speaking,
      };
      const st = await pc.getStats();
      st.forEach((r) => {
        if (r.type === "inbound-rtp" && (r.kind === "audio" || r.mediaType === "audio")) {
          info.bytesReceived = r.bytesReceived;
          info.audioLevel = r.audioLevel;
        }
        if (r.type === "outbound-rtp" && (r.kind === "audio" || r.mediaType === "audio")) info.bytesSent = r.bytesSent;
      });
      out.peers[seat] = info;
    }
    out.rings = document.querySelectorAll(".voice-speaking").length;
    return out;
  });
}

async function main() {
  await waitDeploy();
  console.log("live tag", TAG);
  const wk = await webkit.launch({ headless: true });
  const cr = await chromium.launch({
    headless: true,
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
  });
  try {
    const iphone = devices["iPhone 13"];
    const wctx = await wk.newContext({ ...iphone });
    const cctx = await cr.newContext({ permissions: ["microphone"] });
    const wp = await wctx.newPage();
    const cp = await cctx.newPage();
    const errs = [];
    wp.on("pageerror", (e) => errs.push("webkit: " + e.message));
    cp.on("pageerror", (e) => errs.push("chromium: " + e.message));

    let code;
    if (!CHROME_HOST) {
      // WebKit creates room (seat 0 => WebKit is the offerer for seat 1)
      await wp.goto(APP_URL + "?fakeMic=1&debug=voice", { waitUntil: "domcontentloaded" });
      await wp.fill("#nicknameInput", "JudySafari");
      await wp.click("#btnCreateRoom");
      await wp.waitForSelector("#lobbyView:not(.hidden)", { timeout: 20000 });
      code = (await wp.textContent("#lobbyCode")).trim();
      await cp.goto(APP_URL + "?room=" + code, { waitUntil: "domcontentloaded" });
      await cp.fill("#nicknameInput", "ChromePal");
      await cp.click("#btnJoinRoom");
      await cp.waitForSelector("#lobbyView:not(.hidden)", { timeout: 20000 });
    } else {
      // Chromium creates room (seat 0 => WebKit joins seat 1 and is the ANSWERER)
      await cp.goto(APP_URL, { waitUntil: "domcontentloaded" });
      await cp.fill("#nicknameInput", "ChromePal");
      await cp.click("#btnCreateRoom");
      await cp.waitForSelector("#lobbyView:not(.hidden)", { timeout: 20000 });
      code = (await cp.textContent("#lobbyCode")).trim();
      await wp.goto(APP_URL + "?room=" + code + "&fakeMic=1&debug=voice", { waitUntil: "domcontentloaded" });
      await wp.fill("#nicknameInput", "JudySafari");
      await wp.click("#btnJoinRoom");
      await wp.waitForSelector("#lobbyView:not(.hidden)", { timeout: 20000 });
    }
    console.log("room", code, CHROME_HOST ? "(Chromium host, WebKit answerer)" : "(WebKit host, WebKit offerer)");

    await wp.click("#btnVoiceJoin");
    await sleep(800);
    await cp.click("#btnVoiceJoin");

    // wait for connection
    for (let i = 0; i < 30; i++) {
      const d = await diag(wp);
      if (Object.values(d.peers).some((p) => p.conn === "connected" && p.ontrack)) break;
      await sleep(1000);
    }
    await sleep(4000);
    const w1 = await diag(wp);
    const c1 = await diag(cp);
    await sleep(3000);
    const w2 = await diag(wp);
    const c2 = await diag(cp);
    console.log("WEBKIT t1", JSON.stringify(w1));
    console.log("WEBKIT t2", JSON.stringify(w2));
    console.log("CHROMIUM t1", JSON.stringify(c1));
    console.log("CHROMIUM t2", JSON.stringify(c2));

    const wPeer = Object.values(w2.peers)[0];
    const cPeer = Object.values(c2.peers)[0];
    assert.ok(wPeer && wPeer.conn === "connected", "WebKit peer not connected");
    assert.ok(cPeer && cPeer.conn === "connected", "Chromium peer not connected");
    assert.equal(wPeer.ontrack, true, "WebKit ontrack did not fire");
    assert.ok(wPeer.bytesReceived > (Object.values(w1.peers)[0].bytesReceived || 0), "WebKit inbound bytes not increasing");
    assert.ok(wPeer.el && wPeer.el.paused === false, "WebKit remote audio element is paused");
    assert.ok(cPeer.bytesReceived > (Object.values(c1.peers)[0].bytesReceived || 0), "Chromium inbound bytes not increasing");

    // Speaking ring on WebKit for the Chromium speaker: Chromium fake mic beeps periodically.
    let ringSeen = false;
    for (let i = 0; i < 40; i++) {
      const d = await diag(wp);
      const p = Object.values(d.peers)[0];
      if (p && (p.speaking || d.rings > 0) && (p.level > 0.005 || p.speaking)) { ringSeen = true; break; }
      await sleep(500);
    }
    console.log("WebKit saw Chromium speaking:", ringSeen, "rings:", (await diag(wp)).rings);
    assert.ok(ringSeen, "WebKit speaking indicator never lit for Chromium speaker");

    // Reverse roles: reload not needed. Also test WebKit as answerer by having Chromium be lower seat? WebKit is seat 0 here.
    // Check debug panel visible
    const dbgVisible = await wp.evaluate(() => !document.getElementById("voiceDebug").classList.contains("hidden"));
    console.log("debug panel visible:", dbgVisible);
    await wp.screenshot({ path: "/workspace/shengji-online-voice-webkit.png" });

    assert.equal(errs.length, 0, errs.join("; "));
    console.log("WEBKIT<->CHROMIUM VOICE TEST PASSED", CHROME_HOST ? "(WebKit answerer)" : "(WebKit offerer)");
  } finally {
    await wk.close();
    await cr.close();
  }
}

main().catch((e) => { console.error("FAILED", e); process.exit(1); });
