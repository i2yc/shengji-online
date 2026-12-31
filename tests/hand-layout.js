// Mobile hand-layout regression test. Uses real engine states injected through a
// browser WebSocket fixture, either against local files or the live Pages client.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import * as R from "../worker/src/roomLogic.js";
import { createDoubleDeck, sortHand, isTrump } from "../src/engine/index.js";

const require = createRequire(import.meta.url);
const puppeteer = require(process.env.PUPPETEER_PATH || "/tmp/pp/node_modules/puppeteer-core");
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const OUT = process.env.OUT_DIR || os.tmpdir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fixture(count) {
  const now = Date.now();
  const room = R.createRoomState("ABCD", "Judy", "fixture-token", now);
  R.markConnected(room, "fixture-token", now);
  R.fillEmptyWithBots(room, "fixture-token", now);
  R.startGame(room, "fixture-token", now);
  const v = R.sanitizeStateForSeat(room, 0, now);
  const deck = createDoubleDeck();
  // Include wide indexes (10, English BJ/SJ), trump cards, and point cards.
  const preferred = ["JOKER-BJ-0", "JOKER-SJ-0", "S-2-0", "D-2-0", "H-10-0", "S-10-0", "C-10-0", "D-10-0"];
  const first = preferred.map((id) => deck.find((c) => c.id === id));
  const hand = [...first, ...deck.filter((c) => !first.includes(c))].slice(0, count);
  const h = v.match.hand;
  h.levelRank = "2";
  h.trumpSuit = "S";
  h.dealer = 0;
  h.declaration = {
    seat: 1, suit: "S", strength: 1, kind: "single",
    cards: [deck.find((c) => c.id === "S-2-1")],
  };
  h.myHand = hand;
  h.handCounts = [count, 25, 25, 25];
  h.dealIndex = 100;
  h.currentTrick = [];
  h.availableDeclarations = [];
  v.match.phase = count > 25 ? "bury" : "playing";
  h.currentTurn = 0;
  h.currentLeader = 0;
  v.seats[1].name = "Alexandra Long";
  v.lastEvent = null;
  v.timers = { declarePauseRemainingMs: 0, declarePauseBy: null, declarePassed: false, trickPauseRemainingMs: 0, trickContinued: false };
  return v;
}

async function check(page, label, count) {
  const result = await page.evaluate(() => {
    const errors = [];
    const cards = [...document.querySelectorAll("#handRows .pcard")];
    const dock = document.getElementById("handDock").getBoundingClientRect();
    const footer = document.getElementById("appFooter").getBoundingClientRect();
    const table = document.getElementById("tableArea").getBoundingClientRect();
    const actions = document.getElementById("actionBar").getBoundingClientRect();
    for (const [i, card] of cards.entries()) {
      const r = card.getBoundingClientRect();
      if (r.left < -0.5 || r.top < -0.5 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5)
        errors.push("Card " + i + " outside viewport: " + JSON.stringify(r));
      if (r.top < dock.top - 0.5 || r.bottom > dock.bottom + 0.5 || r.bottom > footer.top + 0.5)
        errors.push("Card " + i + " outside hand dock / behind footer");
      if (r.top < actions.bottom - 0.5)
        errors.push("Card " + i + " overlaps action bar");
      const points = [["corner", r.left + 4, r.top + 4]];
      for (const sel of [".pc-rank", ".pc-suit", ".pc-trump-tag"]) {
        const node = card.querySelector(sel);
        if (!node || getComputedStyle(node).display === "none") continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const t = range.getBoundingClientRect();
        if (!t.width) continue;
        for (const x of [t.left + 0.5, (t.left + t.right) / 2, t.right - 0.5])
          points.push([sel, x, (t.top + t.bottom) / 2]);
      }
      for (const [name, x, y] of points) {
        const hit = document.elementFromPoint(x, y);
        if (!hit || hit.closest(".pcard") !== card) {
          errors.push("Card " + i + " (" + card.dataset.cardId + ") " + name +
            " covered at " + x.toFixed(1) + "," + y.toFixed(1) + " by " +
            (hit ? hit.className || hit.id : "nothing"));
          break;
        }
      }
    }
    const controls = [...document.querySelectorAll("#actionBar button")];
    for (const c of controls) {
      const r = c.getBoundingClientRect();
      const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
      if (r.left < 0 || r.right > innerWidth || !hit || !c.contains(hit))
        errors.push("Control not visible: " + c.textContent);
    }
    return {
      errors, count: cards.length,
      rows: document.querySelectorAll("#handRows .hand-row").length,
      tableHeight: table.height,
      overflow: document.documentElement.scrollWidth > innerWidth,
    };
  });
  assert.equal(result.count, count, label + ": card count");
  assert.deepEqual(result.errors, [], label + ":\n" + result.errors.join("\n"));
  assert.equal(result.overflow, false, label + ": horizontal page overflow");
  assert.ok(result.tableHeight >= 100, label + ": table too small (" + result.tableHeight + ")");
  return result;
}

async function main() {
  const mime = { ".html": "text/html", ".css": "text/css", ".js": "application/javascript", ".webmanifest": "application/manifest+json" };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://localhost");
    const f = path.join(ROOT, u.pathname === "/" ? "index.html" : u.pathname);
    if (!f.startsWith(ROOT + path.sep) || !fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "Content-Type": mime[path.extname(f)] || "application/octet-stream" });
    fs.createReadStream(f).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = process.env.LIVE_URL || "http://127.0.0.1:" + server.address().port + "/";
  const browser = await puppeteer.launch({
    executablePath: "/usr/bin/google-chrome", headless: "new",
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });
  const failures = [];
  let cases = 0;
  try {
    for (const [width, height] of [[375, 667], [390, 844], [430, 932], [375, 553]]) {
      for (const lang of ["zh", "en"]) {
        const ctx = await browser.createBrowserContext();
        const page = await ctx.newPage();
        await page.setViewport({ width, height, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
        page.on("pageerror", (e) => failures.push(e.message));
        await page.evaluateOnNewDocument((lang) => {
          localStorage.setItem("shengji_online_lang", lang);
          localStorage.setItem("shengji_online_sound", "false");
          localStorage.setItem("shengji_online_tokens_v1", JSON.stringify({ ABCD: "fixture-token" }));
          class FixtureWebSocket {
            static OPEN = 1;
            constructor() {
              this.readyState = 1;
              window.fixtureSocket = this;
              setTimeout(() => this.onopen && this.onopen(), 0);
            }
            send() {}
            close() { this.readyState = 3; }
          }
          window.WebSocket = FixtureWebSocket;
        }, lang);
        await page.goto(base + "?room=ABCD", { waitUntil: "networkidle2" });

        for (const safe of [false, true]) {
          // Chrome cannot draw iPhone safe areas; inject equivalent CSS variables.
          await page.evaluate((safe, height) => {
            document.documentElement.style.setProperty("--safe-top", safe ? (height >= 844 ? "47px" : "0px") : "0px");
            document.documentElement.style.setProperty("--safe-bottom", safe ? "34px" : "0px");
          }, safe, height);
          for (const count of [25, 27, 33]) {
            const label = width + "x" + height + " " + lang + " " + count + " cards" + (safe ? " safe-area" : "");
            try {
              await page.evaluate((v) => {
                window.fixtureSocket.onmessage({ data: JSON.stringify(v) });
              }, fixture(count));
              const r = await check(page, label, count);
              if (!safe && width === 390 && lang === "zh" && (count === 25 || count === 33)) {
                }

              // Select cards at the beginning, middle, and end of the hand.
              const indexes = [0, Math.floor(count / 2), count - 1];
              const tops = [];
              for (const i of indexes) {
                const id = await page.$$eval("#handRows .pcard", (els, i) => els[i].dataset.cardId, i);
                const before = await page.$eval('#handRows [data-card-id="' + id + '"]', (e) => e.getBoundingClientRect().top);
                const box = await page.$eval('#handRows [data-card-id="' + id + '"]', (e) => {
                  const r = e.getBoundingClientRect(); return { x: r.left + 8, y: r.top + 10 };
                });
                await page.touchscreen.tap(box.x, box.y);
                tops.push({ id, before });
              }
              await sleep(180);
              await check(page, label + " selected", count);
              for (const { id, before } of tops) {
                const after = await page.$eval('#handRows [data-card-id="' + id + '"]', (e) => ({
                  selected: e.classList.contains("selected"), top: e.getBoundingClientRect().top,
                }));
                assert.equal(after.selected, true, label + ": touch did not select " + id);
                assert.ok(after.top < before - 3, label + ": selected card did not lift");
              }

              if (!safe && width === 390 && lang === "zh" && (count === 25 || count === 33))
                await page.screenshot({ path: path.join(OUT, "shengji-hand-" + count + ".png") });
              if (!safe && lang === "en" && count === 33)
                await page.screenshot({ path: path.join(OUT, "shengji-hand-en-" + width + "x" + height + ".png") });

              // Deselect so the next fixture starts clean.
              for (const { id } of tops)
                await page.$eval('#handRows [data-card-id="' + id + '"]', (e) => e.click());

              // A dealer may also be another player: check the other seats' perspective.
              cases++;
              console.log("PASS " + label + " (" + r.rows + " rows, table " + Math.round(r.tableHeight) + "px)");
            } catch (e) {
              failures.push(label + ": " + e.message);
              console.error("FAIL " + label + ": " + e.message);
            }
          }
        }

        if (width === 390 && lang === "zh") {
          // Dynamic Safari toolbar: shrink and restore without reloading.
          await page.evaluate((v) => window.fixtureSocket.onmessage({ data: JSON.stringify(v) }), fixture(33));
          await page.setViewport({ width: 375, height: 553, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
          await sleep(300);
          try {
            await check(page, "dynamic resize to 375x553", 33);
            await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
            await sleep(300);
            await check(page, "dynamic resize back to 390x844", 33);
            console.log("PASS dynamic resize");
          } catch (e) { failures.push(e.message); }
        }
        await ctx.close();
      }
    }
  } finally {
    await browser.close();
    server.close();
  }
  if (failures.length) {
    console.error(failures.length + " failure(s)");
    process.exit(1);
  }
  console.log("All " + cases + " hand-layout cases passed.");
}

main().catch((e) => { console.error(e); process.exit(1); });
