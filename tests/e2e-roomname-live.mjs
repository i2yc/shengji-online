// Live custom room name E2E.
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const puppeteer = require("/tmp/pp/node_modules/puppeteer-core");

const APP_URL = "https://i2yc.github.io/shengji-online/";
const API = "https://shengji-online-api.judybuildsapps.workers.dev";
const TAG = "20261231-name1";
const VIEWPORT = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, body) {
  const res = await fetch(API + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { Origin: "https://i2yc.github.io", "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, data: await res.json() };
}
async function waitDeploy() {
  for (let i = 0; i < 60; i++) {
    const t = await (await fetch(APP_URL + "?_=" + Date.now(), { cache: "no-store" })).text();
    if (t.includes(TAG)) return;
    await sleep(3000);
  }
  throw new Error("deploy not live");
}
const errors = [];
async function makePhone(browser) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport(VIEWPORT);
  await page.setCacheEnabled(false);
  page.on("pageerror", (e) => errors.push(e.message));
  return page;
}
async function visible(page, sel, timeout = 15000) {
  await page.waitForFunction((s) => {
    const e = document.querySelector(s);
    return e && !e.classList.contains("hidden") && e.offsetParent !== null;
  }, { timeout }, sel);
}
async function setValue(page, id, value) {
  await page.$eval("#" + id, (e, v) => { e.value = v; e.dispatchEvent(new Event("input", { bubbles: true })); }, value);
}
const text = (page, sel) => page.$eval(sel, (e) => e.textContent.trim());
async function lobby(page, name) {
  await visible(page, "#lobbyView");
  await page.waitForFunction((n) => document.getElementById("lobbyCode").textContent.trim() === n &&
    document.querySelector("#lobbyConnDot").className === "conn-dot", { timeout: 15000 }, name);
}
const savedToken = (page, code) => page.evaluate((c) => localStorage.getItem("shengji_online_token_" + c), code);

await waitDeploy();
let name = "牌神测试";
const existing = await api("/api/rooms/" + encodeURIComponent(name) + "/info");
if (existing.status === 200) {
  name = "牌神测试" + String(Date.now()).slice(-4);
  console.log("牌神测试 already exists from a previous run; using", name);
}
const invite = APP_URL + "?room=" + encodeURIComponent(name);
const browser = await puppeteer.launch({
  executablePath: "/usr/bin/google-chrome", headless: "new",
  args: ["--no-sandbox", "--disable-setuid-sandbox"],
});
try {
  const host = await makePhone(browser);
  const p2 = await makePhone(browser);
  const p3 = await makePhone(browser);
  const watcher = await makePhone(browser);

  await host.goto(APP_URL, { waitUntil: "networkidle2" });
  await setValue(host, "customRoomNameInput", "  " + name + "  ");
  await setValue(host, "nicknameInput", "Judy");
  assert.equal(await text(host, "#lblCustomRoomName"), "自定义房间名（可不填）");
  const createShot = await host.screenshot({ encoding: "base64" });

  await setValue(host, "customRoomNameInput", "bad name");
  await host.click("#btnCreateRoom");
  await visible(host, "#entryError");
  console.log("invalid name:", await text(host, "#entryError"));

  await setValue(host, "customRoomNameInput", "  " + name + "  ");
  await host.click("#btnCreateRoom");
  await lobby(host, name);
  assert.equal(new URL(host.url()).searchParams.get("room"), name);
  assert.equal(await host.$eval("#lobbyQr", (e) => e.dataset.url), invite);
  await host.evaluate(() => {
    window.__copied = null;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (v) => { window.__copied = v; } } });
  });
  await host.click("#btnCopyLink");
  assert.equal(await host.evaluate(() => window.__copied), invite);
  const hostToken = await savedToken(host, name);
  assert.ok(hostToken);
  console.log("created", name, "invite QR and copy link:", invite);

  await p2.goto(APP_URL, { waitUntil: "networkidle2" });
  await setValue(p2, "nicknameInput", "小美");
  await setValue(p2, "customRoomNameInput", name);
  await p2.click("#btnCreateRoom");
  await visible(p2, "#entryError");
  assert.equal(await text(p2, "#entryError"), "这个房间名已被使用，请换一个");
  await p2.click("#btnLang");
  assert.equal(await text(p2, "#lblCustomRoomName"), "Custom room name (optional)");
  await p2.click("#btnCreateRoom");
  await p2.waitForFunction(() => document.getElementById("entryError").textContent === "Name taken");
  await p2.click("#btnLang");
  console.log("duplicate rejected in Chinese and English");

  await setValue(p2, "roomCodeInput", " " + name + " ");
  await p2.click("#btnJoinRoom");
  await lobby(p2, name);
  console.log("second browser joined by typing the name");

  await p3.goto(invite, { waitUntil: "networkidle2" });
  assert.equal(await p3.$eval("#roomCodeInput", (e) => e.value), name);
  await setValue(p3, "nicknameInput", "阿明");
  await p3.click("#btnJoinRoom");
  await lobby(p3, name);
  console.log("third browser joined via invite link");

  await watcher.goto(invite, { waitUntil: "networkidle2" });
  await setValue(watcher, "nicknameInput", "小王");
  await watcher.click("#btnWatchRoom");
  await visible(watcher, "#lobbyView");
  const info = await api("/api/rooms/" + encodeURIComponent(name) + "/info");
  assert.equal(info.data.seats.filter((s) => s.type === "human").length, 3);
  const watcherToken = await savedToken(watcher, name);
  assert.ok(watcherToken);
  const session = await api("/api/rooms/" + encodeURIComponent(name) + "/session", { token: watcherToken });
  assert.equal(session.data.ok, true);
  console.log("spectator joined via invite link");

  await sleep(500);
  const lobbyShot = await host.screenshot({ encoding: "base64" });

  await host.reload({ waitUntil: "networkidle2" });
  await lobby(host, name);
  assert.equal(await savedToken(host, name), hostToken);
  await host.click("#btnLeaveLobby");
  await visible(host, "#btnReturnRoom");
  assert.equal(await text(host, "#btnReturnRoom"), "回到房间 " + name);
  await host.goto(APP_URL, { waitUntil: "networkidle2" });
  await visible(host, "#btnReturnRoom");
  await host.click("#btnReturnRoom");
  await lobby(host, name);
  await watcher.reload({ waitUntil: "networkidle2" });
  await lobby(watcher, name);
  assert.equal(await savedToken(watcher, name), watcherToken);
  console.log("reload and return-to-room restored player and spectator");

  const random = await makePhone(browser);
  await random.goto(APP_URL, { waitUntil: "networkidle2" });
  await setValue(random, "nicknameInput", "RandomHost");
  await random.click("#btnCreateRoom");
  await visible(random, "#lobbyView");
  const code = await text(random, "#lobbyCode");
  assert.match(code, /^[A-HJ-NP-Z2-9]{4}$/);
  const randomGuest = await makePhone(browser);
  await randomGuest.goto(APP_URL, { waitUntil: "networkidle2" });
  await setValue(randomGuest, "nicknameInput", "RandomGuest");
  await setValue(randomGuest, "roomCodeInput", code.toLowerCase());
  await randomGuest.click("#btnJoinRoom");
  await lobby(randomGuest, code);
  console.log("blank name created random room", code, "and guest joined");

  // Mixed-case Latin name in a 6-player room, plus a maximum-length rare-character QR.
  const suffix = String(Date.now()).slice(-4);
  const mixed = "Judy_" + suffix;
  const a = await api("/api/rooms", { name: "Host6", roomName: mixed, numPlayers: 6 });
  assert.equal(a.status, 200);
  const dup = await api("/api/rooms", { name: "Other", roomName: mixed.toUpperCase() });
  assert.equal(dup.status, 409);
  const six = await makePhone(browser);
  await six.goto(APP_URL + "?room=" + encodeURIComponent(mixed.toLowerCase()), { waitUntil: "networkidle2" });
  await setValue(six, "nicknameInput", "Guest6");
  await six.click("#btnJoinRoom");
  await lobby(six, mixed);
  const sixInfo = await api("/api/rooms/" + encodeURIComponent(mixed) + "/info");
  assert.equal(sixInfo.data.numPlayers, 6);
  console.log("6-player mixed-case room displayed as", mixed);

  if (process.env.LEGACY_ROOM_FILE && fs.existsSync(process.env.LEGACY_ROOM_FILE)) {
    const legacy = JSON.parse(fs.readFileSync(process.env.LEGACY_ROOM_FILE, "utf8"));
    const legacyPage = await makePhone(browser);
    await legacyPage.evaluateOnNewDocument((l) => {
      localStorage.setItem("shengji_online_token_" + l.code, l.token);
      localStorage.setItem("shengji_online_last_room_v1", l.code);
    }, legacy);
    await legacyPage.goto(APP_URL + "?room=" + legacy.code, { waitUntil: "networkidle2" });
    await lobby(legacyPage, legacy.code);
    assert.equal(await savedToken(legacyPage, legacy.code), legacy.token);
    console.log("pre-deployment room still works:", legacy.code);
  }

  const combine = await browser.newPage();
  await combine.setViewport({ width: 820, height: 864, deviceScaleFactor: 1 });
  await combine.setContent('<html><body style="margin:0;background:#082d1b;display:flex;gap:20px;padding:10px;align-items:flex-start;">' +
    [createShot, lobbyShot].map((b) => '<img style="width:390px;height:844px" src="data:image/png;base64,' + b + '">').join("") +
    "</body></html>");
  await combine.screenshot({ path: "/workspace/shengji-online-roomname.png" });
  assert.deepEqual(errors, []);
  console.log("saved /workspace/shengji-online-roomname.png");
  console.log("ROOM NAME LIVE E2E PASSED");
} finally {
  await browser.close();
}
