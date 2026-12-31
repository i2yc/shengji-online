import test from "node:test";
import assert from "node:assert/strict";
import * as R from "../worker/src/roomLogic.js";
import { choosePlay } from "../src/ai/index.js";

function setup() {
  const room=R.createRoomState("ABCD","Judy","host",1000);
  R.markConnected(room,"host",1000);
  R.joinRoom(room,"小美","offline",1,1001);
  R.markDisconnected(room,1,1002);
  R.joinRoom(room,"Friend","online",2,1003);
  return room;
}

test("only host can kick other human players, never themselves",()=>{
 const room=setup();
 const before=JSON.stringify(room);
 assert.equal(R.kickPlayer(room,"online",1).error,"host_only");
 assert.equal(R.kickPlayer(room,"host",0).error,"cannot_kick_self");
 assert.equal(R.kickPlayer(room,"host",3).error,"not_human");
 assert.equal(R.kickPlayer(room,"host",4).error,"invalid_seat");
 assert.equal(R.kickPlayer(room,"host",1,1004,{name:"Someone else"}).error,"seat_changed");
 assert.equal(JSON.stringify(room),before);
});

test("lobby kick frees offline and online seats and invalidates old tokens",()=>{
 let room=setup();
 assert.equal(R.kickPlayer(room,"host",1,1010).ok,true);
 assert.equal(room.seats[1].type,"empty");
 assert.equal(R.kickPlayer(room,"host",2,1011).ok,true);
 assert.equal(room.seats[2].type,"empty");
 room=JSON.parse(JSON.stringify(room));
 for(const token of ["offline","online"]){
   assert.equal(R.findSeatByToken(room,token),-1);
   assert.equal(R.markConnected(room,token,1012),-1);
   assert.equal(R.joinRoom(room,"小美",token,1,1013).error,"removed_by_host");
 }
 R.toggleSeatBot(room,"host",1,1014);
 assert.equal(room.seats[1].type,"bot");
 const joined=R.joinRoom(room,"小美","new-token",1,1015);
 assert.equal(joined.ok,true);
 assert.equal(joined.reconnected,false);
 assert.equal(joined.seat,2);
 assert.equal(joined.token,"new-token");
 assert.equal(R.sanitizeStateForSeat(room,2).isHost,false);
 assert.equal(R.sanitizeStateForSeat(room,0).isHost,true);
});

test("mid-game kick gives the same hand to a bot, which continues playing",()=>{
 const room=setup();
 R.fillEmptyWithBots(room,"host",1020);
 let now=1030;
 R.startGame(room,"host",now);
 for(let i=0;i<100 && room.match.phase!=="playing";i++){
   now+=10000;
   if(room.match.phase==="bury" && room.match.hand.dealer===0){
     R.handleBury(room,"host",room.match.hand.hands[0].slice(0,8).map(c=>c.id),now);
   }else if(room.match.phase==="bury" && room.match.hand.dealer===2){
     R.handleBury(room,"online",room.match.hand.hands[2].slice(0,8).map(c=>c.id),now);
   }else R.tickRoom(room,now);
 }
 assert.equal(room.match.phase,"playing");
 room.match.hand.currentTurn=1;
 room.timers.botActionAt=null;
 const hand=structuredClone(room.match.hand.hands[1]);
 assert.equal(R.kickPlayer(room,"host",1,now).ok,true);
 assert.equal(room.seats[1].type,"bot");
 assert.deepEqual(room.match.hand.hands[1],hand);
 assert.ok(room.timers.botActionAt!=null);

 assert.equal(R.joinRoom(room,"小美","offline",1,now).error,"removed_by_host");
 assert.equal(R.joinRoom(room,"小美","another-browser",1,now).ok,false);
 assert.equal(R.pickSeat(room,"offline",0,now).ok,false);

 now+=1000;
 R.tickRoom(room,now);
 assert.ok(room.match.hand.hands[1].length<hand.length,"bot played from the kicked player's hand");
 assert.equal(room.match.hand.currentTrick.at(-1)?.seat ?? room.match.hand.lastTrick?.plays.find(p=>p.seat===1)?.seat,1);
 const view=JSON.stringify(R.sanitizeStateForSeat(room,0));
 assert.equal(view.includes("removedPlayers"),false);
 assert.equal(view.includes('"offline"'),false);

 assert.equal(R.kickPlayer(room,"host",2,now).ok,true);
 assert.equal(room.seats[2].type,"bot");

 for(let i=0;i<500 && room.match.phase==="playing";i++){
   now+=1000;
   const h=room.match.hand;
   if(room.timers.trickPauseUntil!=null) R.handleContinueTrick(room,"host",now);
   else if(h.currentTurn===0){
     const cards=choosePlay(room.match,0,"normal");
     assert.equal(R.handlePlay(room,"host",cards.map(c=>c.id),now).ok,true);
   }else R.tickRoom(room,now);
 }
 assert.equal(room.match.phase,"hand_summary");
});

test("kicking during dealing releases the removed player's declaration pause",()=>{
 const room=setup();
 R.markConnected(room,"offline",1010);
 R.startGame(room,"host",1020);
 room.timers.nextDealAt=null;
 room.timers.declarePauseUntil=6000;
 room.timers.declarePauseBy=1;
 R.kickPlayer(room,"host",1,1030);
 assert.equal(room.timers.declarePauseUntil,null);
 assert.equal(room.timers.nextDealAt,1180);
});
