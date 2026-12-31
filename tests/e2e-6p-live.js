// Live E2E test for 6-player 3-deck (3v3) mode against live GitHub Pages + Cloudflare Worker.
// Runs 3 iPhone Chrome clients + 3 bots through a full 26-trick hand, checks mobile layout on 4 viewports,
// and captures /workspace/shengji-online-6p-lobby.png and /workspace/shengji-online-6p-game.png.
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const puppeteer = require("/tmp/pp/node_modules/puppeteer-core");

const APP_URL = "https://i2yc.github.io/shengji-online/";
const VIEWPORTS = [
  { name: "375x667", width: 375, height: 667 },
  { name: "390x844", width: 390, height: 844 },
  { name: "430x932", width: 430, height: 932 },
  { name: "375x553", width: 375, height: 553 },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForLiveDeploy(timeoutMs = 90000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const resp = await fetch(`${APP_URL}?_=${Date.now()}`, { cache: "no-store" });
    const text = await resp.text();
    if (text.includes("20261231-voice2")) return;
    await sleep(3000);
  }
  throw new Error("Timed out waiting for GitHub Pages to serve 20261231-voice2");
}

async function makePhone(browser, vp = { width: 390, height: 844 }) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width: vp.width, height: vp.height, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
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

async function checkLayout(page, label) {
  const metrics = await page.evaluate(() => {
    const app = document.getElementById("app");
    const handRows = document.getElementById("handRows");
    const felt = document.getElementById("tableFelt");
    const cards = Array.from(document.querySelectorAll("#handRows .pcard"));
    const appRect = app.getBoundingClientRect();
    const feltRect = felt.getBoundingClientRect();
    const handRect = handRows.getBoundingClientRect();
    const outOfBounds = cards.filter((c) => {
      const r = c.getBoundingClientRect();
      return r.left < -2 || r.right > window.innerWidth + 2 || r.bottom > window.innerHeight + 2;
    }).length;
    const seatsVisible = [0, 1, 2, 3, 4, 5].filter((i) => {
      const s = document.getElementById(`vseat${i}`);
      return s && !s.classList.contains("hidden") && s.getBoundingClientRect().height > 0;
    }).length;
    return {
      vw: window.innerWidth,
      vh: window.innerHeight,
      appH: Math.round(appRect.height),
      feltH: Math.round(feltRect.height),
      handH: Math.round(handRect.height),
      cardCount: cards.length,
      outOfBounds,
      seatsVisible,
      scrollOverflowX: document.documentElement.scrollWidth > window.innerWidth + 2,
    };
  });
  console.log(`  [layout ${label}]`, JSON.stringify(metrics));
  assert.equal(metrics.seatsVisible, 6, `Expected 6 visible seats on ${label}`);
  assert.equal(metrics.outOfBounds, 0, `Out-of-bounds hand cards on ${label}`);
  assert.equal(metrics.scrollOverflowX, false, `Horizontal overflow on ${label}`);
}

async function main() {
  console.log("Waiting for GitHub Pages to serve 20261231-voice2...");
  await waitForLiveDeploy();
  console.log("Live client updated!");

  const browser = await puppeteer.launch({
    executablePath: "/usr/bin/google-chrome",
    headless: "new",
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  try {
    const phones = await Promise.all([0, 1, 2].map(() => makePhone(browser)));
    const names = ["Judy", "小美", "大明"];

    // Phone 0 opens entry, verifies 4P is default, then selects 6P · 三副牌
    await phones[0].page.goto(APP_URL, { waitUntil: "networkidle2" });
    const default4Active = await phones[0].page.$eval('#btnEntryMode4', (el) => el.classList.contains('active'));
    assert.equal(default4Active, true, "Default mode should be 4P");

    await phones[0].page.click("#btnEntryMode6");
    await phones[0].page.evaluate((n) => {
      document.getElementById("nicknameInput").value = n;
    }, names[0]);
    await phones[0].page.click("#btnCreateRoom");
    await waitForVisible(phones[0].page, "#lobbyView");
    const roomCode = await phones[0].page.$eval("#lobbyCode", (el) => el.textContent.trim());
    assert.match(roomCode, /^[A-Z2-9]{4,6}$/, `Bad room code: ${roomCode}`);
    console.log("Created 6-player room:", roomCode);

    // Host sets fast deal speed
    await phones[0].page.click('#segSpeed .seg-btn[data-val="fast"]');

    // Phones 1 & 2 join via invite link
    for (let i = 1; i < 3; i++) {
      await phones[i].page.goto(`${APP_URL}?room=${roomCode}`, { waitUntil: "networkidle2" });
      await phones[i].page.evaluate((n) => {
        document.getElementById("nicknameInput").value = n;
      }, names[i]);
      await phones[i].page.click("#btnJoinRoom");
      await waitForVisible(phones[i].page, "#lobbyView");
    }

    // Host fills remaining 3 seats with bots
    await phones[0].page.click("#btnFillBots");
    await phones[0].page.waitForFunction(
      () => {
        const cards = document.querySelectorAll("#seatsGrid .seat-card");
        const txt = document.getElementById("seatsGrid")?.textContent || "";
        return cards.length === 6 && txt.includes("Judy") && txt.includes("小美") && txt.includes("大明") && txt.includes("电脑");
      },
      { timeout: 10000 }
    );
    await sleep(350);

    // Capture 6-player lobby screenshot
    await phones[0].page.screenshot({ path: "/workspace/shengji-online-6p-lobby.png" });
    console.log("Saved /workspace/shengji-online-6p-lobby.png");

    // Start game
    await phones[0].page.click("#btnStartGame");
    await Promise.all(phones.map((p) => waitForVisible(p.page, "#tableArea", 15000)));
    console.log("6-player game started on all 3 human phones + 3 bots.");

    let capturedGameShot = false;
    let checkedAllViewports = false;
    let handDone = false;
    const deadline = Date.now() + 180_000;

    while (!handDone && Date.now() < deadline) {
      // Check if summary modal is open on phone 0
      const modalOpen = await phones[0].page.evaluate(() => {
        const b = document.getElementById("modalBackdrop");
        const btn = document.getElementById("btnModalNextHand");
        return b && !b.classList.contains("hidden") && !!btn;
      });
      if (modalOpen) {
        handDone = true;
        break;
      }

      // Check mid-trick screenshot & multi-viewport layout once at least 3 seats have played cards in a trick
      if (!capturedGameShot) {
        const playedCount = await phones[0].page.evaluate(() => {
          let n = 0;
          for (let v = 0; v < 6; v++) {
            const slot = document.getElementById(`vslot${v}`);
            if (slot && slot.querySelectorAll(".mini-card").length > 0) n++;
          }
          return n;
        });
        const cardCount = await phones[0].page.$$eval("#handRows .pcard", (els) => els.length);
        if (playedCount >= 4 && cardCount >= 18) {
          await phones[0].page.screenshot({ path: "/workspace/shengji-online-6p-game.png" });
          console.log(`Saved /workspace/shengji-online-6p-game.png (seats with played cards: ${playedCount}, hand: ${cardCount})`);
          capturedGameShot = true;

          if (!checkedAllViewports) {
            for (const vp of VIEWPORTS) {
              await phones[0].page.setViewport({ width: vp.width, height: vp.height, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
              await sleep(180);
              await checkLayout(phones[0].page, vp.name);
            }
            // Restore 390x844
            await phones[0].page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
            checkedAllViewports = true;
          }
        }
      }

      // Drive each human phone (pass declare, bury 6 cards, play via Hint+Play, continue trick)
      for (let i = 0; i < phones.length; i++) {
        const p = phones[i].page;
        await p.evaluate((allowCont) => {
          window.__allowContinue = allowCont;
          // 1. Pass declare if declareBar is visible
          const passBtn = document.querySelector("#declareBar .act-secondary");
          if (passBtn && !document.getElementById("declareBar").classList.contains("hidden")) {
            passBtn.click();
            return;
          }
          // 2. Bury 6 cards if btnBuryConfirm is visible
          const buryBtn = document.getElementById("btnBuryConfirm");
          if (buryBtn) {
            const selected = document.querySelectorAll("#handRows .pcard.selected").length;
            if (selected < 6) {
              const cards = Array.from(document.querySelectorAll("#handRows .pcard:not(.selected)"));
              for (let k = 0; k < 6 - selected && k < cards.length; k++) {
                cards[cards.length - 1 - k].click();
              }
            }
            const b2 = document.getElementById("btnBuryConfirm");
            if (b2 && !b2.disabled) b2.click();
            return;
          }
          // 3. Continue trick if button is visible (only after game screenshot is captured)
          const btns = Array.from(document.querySelectorAll("#actionButtons button"));
          const contBtn = btns.find((b) => b.textContent.includes("继续") || b.textContent.includes("Continue"));
          if (contBtn && !contBtn.disabled && window.__allowContinue) {
            contBtn.click();
            return;
          }
          // 4. Play turn: click Hint then Play
          const hintBtn = btns.find((b) => b.textContent.includes("提示") || b.textContent.includes("Hint"));
          const playBtn = btns.find((b) => b.textContent.includes("出牌") || b.textContent.includes("Play"));
          if (hintBtn && playBtn && !hintBtn.disabled) {
            if (playBtn.disabled) hintBtn.click();
            const p2 = Array.from(document.querySelectorAll("#actionButtons button")).find(
              (b) => b.textContent.includes("出牌") || b.textContent.includes("Play")
            );
            if (p2 && !p2.disabled) p2.click();
          }
        }, capturedGameShot);
      }

      await sleep(220);
    }

    assert.equal(handDone, true, "6-player hand did not finish within timeout");
    assert.equal(capturedGameShot, true, "Did not capture 6-player mid-trick screenshot");

    const summaryText = await phones[0].page.$eval("#modalBody", (el) => el.textContent.replace(/\s+/g, " ").trim());
    console.log("6-player hand finished! Summary:", summaryText);

    // Quick bilingual toggle check (EN)
    await phones[0].page.click("#modalClose");
    await phones[0].page.click("#btnLang");
    await sleep(150);
    const hudEn = await phones[0].page.$eval("#hudLevels", (el) => el.textContent.trim());
    assert.ok(hudEn.includes("Team A"), `Expected EN Team A HUD, got: ${hudEn}`);
    console.log("EN HUD verified:", hudEn);

    for (let i = 0; i < phones.length; i++) {
      assert.equal(phones[i].errors.length, 0, `Page errors on phone ${i}: ${phones[i].errors.join("; ")}`);
    }
    console.log("ALL 6-PLAYER LIVE E2E CHECKS PASSED!");
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("E2E 6P FAILED:", err);
  process.exit(1);
});
