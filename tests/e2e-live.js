// Real end-to-end multiplayer test against live GitHub Pages + Cloudflare Worker.
// Runs 4 iPhone-sized headless Chrome contexts in parallel.
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const puppeteer = require("/tmp/pp/node_modules/puppeteer-core");

const APP_URL = "https://i2yc.github.io/shengji-online/";
const VIEWPORT = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

async function makePhone(browser) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport(VIEWPORT);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  return { ctx, page, errors };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

async function main() {
  const browser = await puppeteer.launch({
    executablePath: "/usr/bin/google-chrome",
    headless: "new",
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  try {
    console.log("=== SCENARIO 1 & 2: 4-human full hand + mid-hand disconnect/reconnect ===");
    const phones = await Promise.all([0, 1, 2, 3].map(() => makePhone(browser)));
    const names = ["Judy", "小美", "大明", "阿芳"];

    // Phone 0 creates room
    await phones[0].page.goto(APP_URL, { waitUntil: "networkidle2" });
    await phones[0].page.evaluate((n) => {
      document.getElementById("nicknameInput").value = n;
    }, names[0]);
    await phones[0].page.click("#btnCreateRoom");
    await waitForVisible(phones[0].page, "#lobbyView");
    const roomCode = await phones[0].page.$eval("#lobbyCode", (el) => el.textContent.trim());
    assert.match(roomCode, /^[A-Z2-9]{4,6}$/, `Bad room code: ${roomCode}`);
    console.log("Created room:", roomCode);

    // Host sets deal speed to fast
    await phones[0].page.click('#segSpeed .seg-btn[data-val="fast"]');

    // Phones 1, 2, 3 join via invite link
    for (let i = 1; i < 4; i++) {
      await phones[i].page.goto(`${APP_URL}?room=${roomCode}`, { waitUntil: "networkidle2" });
      await phones[i].page.evaluate((n) => {
        document.getElementById("nicknameInput").value = n;
      }, names[i]);
      await phones[i].page.click("#btnJoinRoom");
      await waitForVisible(phones[i].page, "#lobbyView");
    }

    // Wait for Phone 0 to see all 4 names in lobby
    await phones[0].page.waitForFunction(
      () => {
        const txt = document.getElementById("seatsGrid")?.textContent || "";
        return txt.includes("Judy") && txt.includes("小美") && txt.includes("大明") && txt.includes("阿芳");
      },
      { timeout: 10000 }
    );
    await sleep(300);

    // Capture lobby screenshot
    await phones[0].page.screenshot({ path: "/workspace/shengji-online-lobby.png" });
    console.log("Saved /workspace/shengji-online-lobby.png");

    // Start game
    await phones[0].page.click("#btnStartGame");
    await Promise.all(phones.map((p) => waitForVisible(p.page, "#tableArea", 15000)));
    console.log("Game started on all 4 phones.");

    // Loop through dealing -> declare -> bury -> playing -> hand_summary
    let declaredOnce = false;
    let gameShotTaken = false;
    let disconnectTested = false;
    let tricksSeen = 0;
    const deadline = Date.now() + 180_000;

    while (Date.now() < deadline) {
      // Check if summary modal appeared on Phone 0
      const summaryOpen = await phones[0].page.evaluate(() => {
        const b = document.getElementById("modalBackdrop");
        const t = document.getElementById("modalTitle")?.textContent || "";
        return b && !b.classList.contains("hidden") && (t.includes("结算") || t.includes("Summary") || t.includes("结束"));
      });
      if (summaryOpen) {
        console.log("Hand summary modal reached!");
        break;
      }

      // Check each phone for actionable buttons
      let acted = false;
      for (let i = 0; i < 4; i++) {
        const page = phones[i].page;
        if (page.isClosed()) continue;

        const action = await page.evaluate((didDeclare) => {
          // 1. Declare bar visible?
          const declBar = document.getElementById("declareBar");
          if (declBar && !declBar.classList.contains("hidden")) {
            if (!didDeclare) {
              const btn = declBar.querySelector("button.act-declare");
              if (btn) { btn.click(); return "declared"; }
            }
            const pass = document.getElementById("btnPassDeclare");
            if (pass) { pass.click(); return "passed_declare"; }
          }

          // 2. Bury button present?
          const buryBtn = document.getElementById("btnBuryConfirm");
          if (buryBtn) {
            const cards = Array.from(document.querySelectorAll("#handRows .pcard"));
            const selected = cards.filter((c) => c.classList.contains("selected"));
            if (selected.length < 8) {
              let needed = 8 - selected.length;
              for (const c of cards) {
                if (!c.classList.contains("selected") && needed > 0) {
                  c.click();
                  needed--;
                }
              }
              return "selecting_bury";
            }
            if (!buryBtn.disabled) {
              buryBtn.click();
              return "buried";
            }
          }

          // 3. Continue trick button?
          const contBtn = document.getElementById("btnContinueTrick");
          if (contBtn && !contBtn.disabled) {
            contBtn.click();
            return "continued_trick";
          }

          // 4. My turn to play? Use Hint + Play!
          const playBtn = document.getElementById("btnPlayCards");
          const hintBtn = document.getElementById("btnHint");
          if (playBtn && hintBtn) {
            if (playBtn.disabled) {
              hintBtn.click();
              return "hinted";
            } else {
              playBtn.click();
              return "played";
            }
          }

          return null;
        }, declaredOnce);

        if (action === "declared") {
          declaredOnce = true;
          console.log(`Phone ${i} (${names[i]}) declared trump!`);
          acted = true;
        } else if (action === "buried") {
          console.log(`Phone ${i} (${names[i]}) buried 8 kitty cards!`);
          acted = true;
        } else if (action === "played") {
          acted = true;
          // Capture live game screenshot once cards are on the table
          if (!gameShotTaken) {
            const playedCount = await phones[0].page.evaluate(
              () => document.querySelectorAll(".trick-slot .mini-card").length
            );
            if (playedCount >= 2) {
              await phones[0].page.screenshot({ path: "/workspace/shengji-online-game.png" });
              gameShotTaken = true;
              console.log("Saved /workspace/shengji-online-game.png");
            }
          }
        } else if (action === "continued_trick") {
          if (i === 0) tricksSeen++;
          acted = true;
        } else if (action) {
          acted = true;
        }
      }

      // Mid-hand disconnect/reconnect test after 2 tricks!
      if (!disconnectTested && tricksSeen >= 2) {
        disconnectTested = true;
        console.log("Testing disconnect/reconnect on Phone 1 (小美)...");
        await phones[1].page.close();

        // Phone 0 should see offline badge
        await phones[0].page.waitForFunction(
          () => !!document.querySelector(".offline-badge"),
          { timeout: 10000 }
        );
        console.log("Verified: Phone 0 sees 掉线 (offline) badge for 小美!");

        // Reopen Phone 1 in same context (preserving localStorage playerToken)
        const newPage = await phones[1].ctx.newPage();
        await newPage.setViewport(VIEWPORT);
        phones[1].page = newPage;
        await newPage.goto(`${APP_URL}?room=${roomCode}`, { waitUntil: "networkidle2" });
        await waitForVisible(newPage, "#tableArea", 15000);

        // Offline badge should clear on Phone 0
        await phones[0].page.waitForFunction(
          () => !document.querySelector(".offline-badge"),
          { timeout: 10000 }
        );
        const reconnectedHand = await newPage.evaluate(
          () => document.querySelectorAll("#handRows .pcard").length
        );
        assert.ok(reconnectedHand > 0, "Reconnected player should have their hand restored");
        console.log(`Verified: Phone 1 auto-reconnected with ${reconnectedHand} cards!`);
      }

      await sleep(acted ? 140 : 250);
    }

    assert.equal(disconnectTested, true, "Disconnect/reconnect test should have run");
    assert.equal(gameShotTaken, true, "Live game screenshot should have been captured");
    for (let i = 0; i < 4; i++) {
      assert.equal(phones[i].errors.length, 0, `Phone ${i} page errors: ${phones[i].errors.join("; ")}`);
    }
    await Promise.all(phones.map((p) => p.ctx.close()));
    console.log("Scenario 1 & 2 PASSED!");

    console.log("\n=== SCENARIO 3: 2 humans + 2 bots + No Throws + Bot Takeover ===");
    const pA = await makePhone(browser);
    const pB = await makePhone(browser);

    await pA.page.goto(APP_URL, { waitUntil: "networkidle2" });
    await pA.page.evaluate(() => (document.getElementById("nicknameInput").value = "Judy"));
    await pA.page.click("#btnCreateRoom");
    await waitForVisible(pA.page, "#lobbyView");
    const code2 = await pA.page.$eval("#lobbyCode", (el) => el.textContent.trim());
    console.log("Created 2H+2B room:", code2);

    // Join Phone B
    await pB.page.goto(`${APP_URL}?room=${code2}`, { waitUntil: "networkidle2" });
    await pB.page.evaluate(() => (document.getElementById("nicknameInput").value = "好友"));
    await pB.page.click("#btnJoinRoom");
    await waitForVisible(pB.page, "#lobbyView");

    // Host fills empty seats with bots, sets No Throws + Fast deal, starts game
    await pA.page.click("#btnFillBots");
    await pA.page.click('#segThrows .seg-btn[data-val="false"]');
    await pA.page.click('#segSpeed .seg-btn[data-val="fast"]');
    await sleep(300);
    await pA.page.click("#btnStartGame");
    await Promise.all([waitForVisible(pA.page, "#tableArea"), waitForVisible(pB.page, "#tableArea")]);

    // Disconnect Phone B and let Host trigger Bot Takeover, then play 2 tricks
    await pB.page.close();
    await pA.page.waitForFunction(() => !!document.querySelector(".takeover-btn"), { timeout: 10000 });
    await pA.page.click(".takeover-btn");
    console.log("Host activated Bot Takeover for disconnected player!");

    let botTricks = 0;
    const deadline2 = Date.now() + 60_000;
    while (Date.now() < deadline2 && botTricks < 2) {
      const act = await pA.page.evaluate(() => {
        const declBar = document.getElementById("declareBar");
        if (declBar && !declBar.classList.contains("hidden")) {
          const pass = document.getElementById("btnPassDeclare");
          if (pass) { pass.click(); return "pass"; }
        }
        const buryBtn = document.getElementById("btnBuryConfirm");
        if (buryBtn) {
          const cards = Array.from(document.querySelectorAll("#handRows .pcard"));
          const sel = cards.filter((c) => c.classList.contains("selected"));
          if (sel.length < 8) {
            let n = 8 - sel.length;
            for (const c of cards) if (!c.classList.contains("selected") && n-- > 0) c.click();
            return "sel";
          }
          if (!buryBtn.disabled) { buryBtn.click(); return "buried"; }
        }
        const contBtn = document.getElementById("btnContinueTrick");
        if (contBtn && !contBtn.disabled) { contBtn.click(); return "cont"; }
        const playBtn = document.getElementById("btnPlayCards");
        const hintBtn = document.getElementById("btnHint");
        if (playBtn && hintBtn) {
          if (playBtn.disabled) { hintBtn.click(); return "hint"; }
          else { playBtn.click(); return "play"; }
        }
        return null;
      });
      if (act === "cont") botTricks++;
      await sleep(220);
    }
    assert.ok(botTricks >= 2, `Expected >=2 tricks completed with 2 bots + takeover, got ${botTricks}`);
    assert.equal(pA.errors.length, 0, `pA errors: ${pA.errors.join("; ")}`);
    await pA.ctx.close();
    await pB.ctx.close();
    console.log("Scenario 3 PASSED!");
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("E2E FAILED:", err);
  process.exit(1);
});
