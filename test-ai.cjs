const fs=require('node:fs');const assert=require('node:assert/strict');
const src=fs.readFileSync(__dirname+'/server.js','utf8');
const body=src.slice(src.indexOf('// ---------------------------------------------------------------- card model'),src.indexOf('function runBotTurn(code)'))+src.slice(src.indexOf('function handle(ws, msg)'),src.indexOf('server.listen(PORT'));
const api=new Function('process','setTimeout',body+`\nbroadcast=()=>{};return {newRoom,rooms,buildDeck,exShuffle,exFresh,exLegal,exApply,exPolicy,exWorld,exRoll,exUtility,exSearchCard,exSearchBid,exSearchTrump,chooseHeuristicCard,chooseHeuristicTrump,chooseHeuristicBid,handle,legalMoveIds,EX_DEFAULT};`)(process,fn=>fn());
const {newRoom,rooms,buildDeck,exShuffle,exFresh,exLegal,exApply,exPolicy,exWorld,exUtility,exSearchCard,chooseHeuristicCard,handle,legalMoveIds}=api;
function seeded(seed){return ()=>{seed=(seed+0x6D2B79F5)|0;let t=Math.imul(seed^seed>>>15,1|seed);t=t+Math.imul(t^t>>>7,61|t)^t;return ((t^t>>>14)>>>0)/4294967296;};}
function deal(seed){const rng=seeded(seed),deck=exShuffle(buildDeck(),rng),hands=[0,1,2,3].map(()=>deck.splice(0,13)),holder=seed%4,bid=7+seed%4;const first=hands.map(h=>h.slice(0,5));const lock=first[holder].find(c=>c.id===api.chooseHeuristicTrump({hands:first},holder));return {hands,holder,bid,lock,first};}
function roomFor(d){const room=newRoom('TEST');room.seats=[0,1,2,3].map(s=>({name:'P'+s,id:'P'+s,connected:true}));room.hands=d.hands.map(h=>h.slice());room.phase='playing';room.turn=d.holder;room.trumpHolder=d.holder;room.trump=d.lock.suit;room.trumpCard=d.lock;room.trumpCardId=d.lock.id;room.highBid={seat:d.holder,amount:d.bid};rooms.set(room.code,room);return room;}
function play(room,id){const seat=room.turn;handle({roomCode:room.code,seat,playerId:'P'+seat,isSpectator:false},{type:'play',cardId:id});}
function check(){let decisions=0,worlds=0,hidden=0,ends=0;for(let i=1;i<=180;i++){
 const d=deal(i),r=roomFor(d),s=exFresh(d.hands,d.holder,d.lock,d.bid),rng=seeded(i*33);
 while(r.phase==='playing'){
 const ids=legalMoveIds(r,r.turn),legal=exLegal(s);assert.deepEqual(ids.slice().sort(),legal.map(c=>c.id).sort());assert(ids.length);
 if(!r.trumpActive)hidden++;let world=null;for(let k=0;k<12&&!world;k++)world=exWorld(r,r.turn,rng);
 assert(world,`no world seed ${i} turn ${r.turn} trick ${r.botTrickHistory.length}`);worlds++;
 assert.deepEqual(world.hands[r.turn].map(c=>c.id).sort(),r.hands[r.turn].map(c=>c.id).sort());assert.deepEqual(world.hands.map(h=>h.length),r.hands.map(h=>h.length));
 assert.equal(new Set(world.hands.flat().map(c=>c.id)).size,world.hands.flat().length);
 const id=ids[Math.floor(rng()*ids.length)],c=legal.find(c=>c.id===id);exApply(s,c);play(r,id);decisions++;
 assert.equal(s.active,r.trumpActive);assert.equal(s.last,r.lastWinnerSeat);assert.deepEqual(s.ace,r.aceWonLastTrick);assert.equal(s.done,r.phase==='handover');assert.deepEqual(s.won,r.tricksWon);if(!s.done){assert.equal(s.pile,r.pile);assert.equal(s.turn,r.turn);}
 }ends++;
 }console.log(JSON.stringify({parityHands:ends,decisions,worlds,hidden}));}
function policyMatch(seed,team,w,other){const d=deal(seed),s=exFresh(d.hands,d.holder,d.lock,d.bid);while(!s.done){const cards=exLegal(s);exApply(s,exPolicy(s,cards,s.turn%2===team?w:other));}return exUtility(s,team);}
const variants=[{hold:1,cost:1,lead:1,scoop:1},{hold:1,cost:.65,lead:1,scoop:1.6},{hold:1,cost:1.5,lead:1,scoop:1.6},{hold:1,cost:1,lead:1.8,scoop:2},{hold:1,cost:1.3,lead:1.5,scoop:.7},{hold:1,cost:.6,lead:.5,scoop:.8}];
function tournament(start,n){return variants.map((w,j)=>{let diff=0;for(let i=start;i<start+n;i++){diff+=policyMatch(i,0,w,variants[0])+policyMatch(i,1,w,variants[0]);}return {j,w,netPerHand:diff/(2*n)};});}
function benchmark(start,n,samples,weights){let total=0,wins=0,loss=0,decisions=0,ms=0;for(let i=start;i<start+n;i++)for(let team=0;team<2;team++){
 const d=deal(i),r=roomFor(d),rng=seeded(i*129+team);while(r.phase==='playing'){
 const seat=r.turn;let id;if(seat%2===team){const t=performance.now();id=exSearchCard(r,seat,{samples,rng,weights});ms+=performance.now()-t;decisions++;}else id=chooseHeuristicCard(r,seat);assert(legalMoveIds(r,seat).includes(id));play(r,id);}
 const margin=r.scores[team]-r.scores[1-team];total+=margin; if(margin>0)wins++;else loss++;
 }return {hands:n*2,wins,loss,netPerHand:total/(n*2),decisions,msPerDecision:ms/decisions};}
function extra(){let bidChecks=0,trumpChecks=0,privacyChecks=0;for(let i=1;i<=30;i++){
 const d=deal(90000+i),room=roomFor(d);room.phase='bidding';room.hands=d.first.map(h=>h.slice());room.bidCount=i%4;room.bidTurn=d.holder;room.firstBidder=(d.holder-room.bidCount+4)%4;room.highBid=room.bidCount?{seat:(d.holder+3)%4,amount:7+i%4}:null;
 const floor=room.highBid?room.highBid.amount+1:7;const amount=api.exSearchBid(room,d.holder,{samples:12,rng:seeded(i)});assert(amount==='pass'||Number.isInteger(amount)&&amount>=floor&&amount<=13);bidChecks++;
 room.phase='pickTrump';room.highBid={seat:d.holder,amount:7+i%4};const id=api.exSearchTrump(room,d.holder,{samples:12,rng:seeded(i)});assert(room.hands[d.holder].some(c=>c.id===id));trumpChecks++;
 const r=roomFor(d);for(let turn=0;turn<8&&r.phase==='playing';turn++){
   const seat=r.turn;const ids=legalMoveIds(r,seat);const a=exSearchCard(r,seat,{samples:8,rng:seeded(i*100+turn)});
   const original=r.hands;const masked=original.map((h,s)=>s===seat?h:new Proxy(h,{get(t,p){if(p==='length')return t.length;throw Error('opponent private hand read: '+String(p));}}));
   r.hands=masked;const b=exSearchCard(r,seat,{samples:8,rng:seeded(i*100+turn)});r.hands=original;assert.equal(a,b);assert(ids.includes(b));privacyChecks++;play(r,a);
 }
}console.log(JSON.stringify({bidChecks,trumpChecks,privacyChecks}));}

if(require.main===module){const mode=process.argv[2]||'check';if(mode==='check')check();if(mode==='extra')extra();if(mode==='train'){const results=tournament(10000,160);console.log(JSON.stringify({trainingHands:160*2*variants.length,results}));const winner=results.reduce((a,b)=>a.netPerHand>=b.netPerHand?a:b);const holdout=tournament(30000,100);console.log(JSON.stringify({chosen:winner,holdoutHands:100*2*variants.length,holdout:holdout[winner.j]}));}if(mode==='bench'){const w=JSON.parse(process.argv[3]||JSON.stringify(variants[0]));console.log(JSON.stringify(benchmark(60000,Number(process.argv[4]||12),Number(process.argv[5]||12),w)));}}
module.exports={api,deal,roomFor,seeded};
