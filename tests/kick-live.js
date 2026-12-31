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


const API="https://shengji-online-api.judybuildsapps.workers.dev";
const savedToken=(page,code)=>page.evaluate(code=>JSON.parse(localStorage.getItem("shengji_online_tokens_v1")||"{}")[code]||null,code);

async function join(browser,code,name){
 const ctx=await browser.createBrowserContext();
 const page=await open(ctx,APP_URL+"?room="+code);
 await page.evaluate(name=>document.getElementById("nicknameInput").value=name,name);
 await page.click("#btnJoinRoom");
 await waitReturned(page,code);
 return {ctx,page,token:await savedToken(page,code),seat:(await state(page)).mySeat};
}
async function apiJoin(page,code,body){
 return page.evaluate(async(api,code,body)=>{
   const r=await fetch(api+"/api/rooms/"+code+"/join",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
   return {status:r.status,...await r.json()};
 },API,code,body);
}
async function removed(page,code){
 await page.waitForFunction(()=>!!document.getElementById("removedNotice") &&
   !document.getElementById("entryView").classList.contains("hidden"),{timeout:15000});
 assert.equal(await page.$eval("#removedNotice",e=>e.textContent),"你已被房主移出房间");
 assert.equal(new URL(page.url()).searchParams.get("room"),null);
 assert.equal(await savedToken(page,code),null);
}

async function main(){
 const browser=await puppeteer.launch({executablePath:"/usr/bin/google-chrome",headless:"new",args:["--no-sandbox","--disable-setuid-sandbox"]});
 try{
  const host=await open(await browser.createBrowserContext());
  const dialogs=[];
  let accept=true;
  host.on("dialog",async d=>{dialogs.push(d.message()); if(accept) await d.accept(); else await d.dismiss();});
  await host.evaluate(()=>document.getElementById("nicknameInput").value="Judy");
  await host.click("#btnCreateRoom");
  await host.waitForFunction(()=>!!window.latestRoomState);
  const code=(await state(host)).code;
  const link=APP_URL+"?room="+code;

  const offline=await join(browser,code,"小美");
  const online=await join(browser,code,"大明");
  const friend=await join(browser,code,"阿芳");
  await offline.page.click("#btnLeaveLobby");
  await host.waitForFunction(s=>window.latestRoomState.seats[s].connected===false,{},offline.seat);

  assert.equal(await host.$$eval("[data-kick-seat]",els=>els.length),3);
  assert.equal(await host.$('[data-kick-seat="0"]'),null);
  assert.equal(await online.page.$$eval("[data-kick-seat]",els=>els.length),0);

  await host.click("#btnLang");
  assert.equal(await host.$eval('[data-kick-seat="2"]',e=>e.textContent),"Remove");
  await host.click("#btnLang");
  assert.equal(await host.$eval('[data-kick-seat="2"]',e=>e.textContent),"踢出");

  // Canceling confirmation keeps an online player.
  accept=false;
  await host.click('[data-kick-seat="'+online.seat+'"]');
  assert.equal(dialogs.at(-1),"确定把 大明 踢出房间吗？");
  assert.equal((await state(host)).seats[online.seat].name,"大明");
  accept=true;

  await host.screenshot({path:"/workspace/shengji-online-kick.png"});
  const beforeDialogs=dialogs.length;
  await host.click('[data-kick-seat="'+offline.seat+'"]');
  await host.waitForFunction(s=>window.latestRoomState.seats[s].type==="empty",{},offline.seat);
  assert.equal(dialogs.length,beforeDialogs,"offline player can be removed directly");

  await offline.page.goto(link,{waitUntil:"networkidle2"});
  await removed(offline.page,code);
  assert.equal((await apiJoin(offline.page,code,{name:"小美",token:offline.token})).error,"removed_by_host");

  // Fill the freed seat with a bot, then fill the lobby and verify nickname-only reclaim fails.
  await host.click("#btnFillBots");
  await host.waitForFunction(()=>window.latestRoomState.seats.every(s=>s.type!=="empty"));
  assert.equal((await apiJoin(friend.page,code,{name:"小美"})).error,"room_full");

  await host.click('[data-kick-seat="'+online.seat+'"]');
  await removed(online.page,code);
  await host.waitForFunction(s=>window.latestRoomState.seats[s].type==="empty",{},online.seat);
  console.log("PASS lobby: offline and online removal, confirmation, freed seats");

  // A removed player may explicitly join again as a new player in the lobby.
  await online.page.evaluate(code=>{
    document.getElementById("nicknameInput").value="大明";
    document.getElementById("roomCodeInput").value=code;
  },code);
  await online.page.click("#btnJoinRoom");
  await waitReturned(online.page,code);
  const newToken=await savedToken(online.page,code);
  assert.notEqual(newToken,online.token);
  const onlineSeat=(await state(online.page)).mySeat;
  console.log("PASS lobby: removed player explicitly rejoined as a new player");

  await host.click('#segSpeed .seg-btn[data-val="fast"]');
  await host.click("#btnStartGame");
  await waitReturned(friend.page,code);

  // Advance until the friend's turn, or the friend must bury cards.
  const deadline=Date.now()+90000;
  let stable=false;
  while(Date.now()<deadline){
   const s=await state(friend.page), m=s?.match;
   if(m && !s.timers.trickPauseRemainingMs &&
      ((m.phase==="bury"&&m.hand.dealer===friend.seat)||(m.phase==="playing"&&m.hand.currentTurn===friend.seat))){
     stable=true; break;
   }
   for(const page of [host,friend.page,online.page]){
    await page.evaluate(()=>{
      const s=window.latestRoomState,m=s?.match;if(!m)return;
      const click=sel=>{const b=document.querySelector(sel);if(b&&!b.disabled)b.click();};
      if((m.phase==="bury"&&m.hand.dealer===s.mySeat)||
         (m.phase==="playing"&&m.hand.currentTurn===s.mySeat&&!s.timers.trickPauseRemainingMs)){
        if(s.seats[s.mySeat].name==="阿芳")return;
      }
      if(!document.getElementById("declareBar").classList.contains("hidden")) click("#btnPassDeclare");
      else if(document.getElementById("btnContinueTrick")) click("#btnContinueTrick");
      else if(document.getElementById("btnBuryConfirm")){
        for(let i=0;i<8;i++){
          const c=document.querySelectorAll("#handRows .pcard")[i];
          if(c&&!c.classList.contains("selected"))c.click();
        }
        click("#btnBuryConfirm");
      }else if(document.getElementById("btnPlayCards")){
        click("#btnHint");click("#btnPlayCards");
      }
    });
   }
   await sleep(250);
  }
  assert.equal(stable,true,"reached target player's mid-game turn");
  const before=await state(friend.page);
  await friend.page.click("#roomChip");
  await friend.page.click("#modalLeaveBtn");
  await host.waitForFunction(s=>!window.latestRoomState.seats[s].connected,{},friend.seat);

  await host.click("#roomChip");
  await host.waitForSelector('#modalSeatList [data-kick-seat="'+friend.seat+'"]');
  await host.click('#modalSeatList [data-kick-seat="'+friend.seat+'"]');
  await host.waitForFunction(s=>window.latestRoomState.seats[s].type==="bot",{},friend.seat);
  await host.waitForFunction((s,count)=>{
    const m=window.latestRoomState.match;
    if(beforePhaseBury(m,s)) return false;
    return m.hand.handCounts[s]<count || m.hand.handCounts[s]===25;
    function beforePhaseBury(m,s){return m.phase==="bury"&&m.hand.dealer===s;}
  },{timeout:15000},friend.seat,before.match.hand.myHand.length);
  const after=await state(host);
  if(before.match.phase==="bury") assert.equal(after.match.hand.handCounts[friend.seat],33-8);
  else assert.ok(after.match.hand.handCounts[friend.seat]<before.match.hand.myHand.length);
  console.log("PASS mid-game: kicked player's turn was played by a bot ("+before.match.phase+")");

  await friend.page.goto(link,{waitUntil:"networkidle2"});
  await removed(friend.page,code);
  assert.equal((await apiJoin(friend.page,code,{name:"阿芳",token:friend.token})).error,"removed_by_host");
  assert.equal((await apiJoin(friend.page,code,{name:"阿芳"})).error,"game_already_started");

  await host.click("#roomChip");
  await host.click('#modalSeatList [data-kick-seat="'+onlineSeat+'"]');
  await removed(online.page,code);
  assert.equal(dialogs.at(-1),"确定把 大明 踢出房间吗？");
  await host.waitForFunction(s=>window.latestRoomState.seats[s].type==="bot",{},onlineSeat);
  assert.equal((await state(host)).isHost,true);
  console.log("PASS mid-game: connected and offline kicked players notified; old tokens and nicknames cannot reclaim");

  assert.deepEqual(errors,[]);
  console.log("All kick browser tests passed.");
 }
 finally{await browser.close();}
}
main().catch(e=>{console.error(e);process.exit(1);});
