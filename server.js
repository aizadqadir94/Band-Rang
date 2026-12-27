// ============================================================================
//  Band Rang — authoritative multiplayer server
//  Serves the client and runs ALL game logic. Clients never decide rules and
//  each player is only ever sent their own hand (so the hidden trump stays hidden).
// ============================================================================
import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { WebSocketServer } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;

// ---------------------------------------------------------------- static files
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
};
const server = http.createServer((req, res) => {
  let urlPath = decodeURIComponent(req.url.split("?")[0]);
  if (urlPath === "/") urlPath = "/index.html";
  const publicRoot = path.join(__dirname, "public");
  const filePath = path.join(publicRoot, urlPath);
  if (!filePath.startsWith(publicRoot)) {
    res.writeHead(403); return res.end("Forbidden");
  }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream" });
    res.end(data);
  });
});

// ---------------------------------------------------------------- card model
const SUITS = ["S", "H", "D", "C"];
const RANKS = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"];
const RANK_VALUE = RANKS.reduce((m, r, i) => ((m[r] = i + 2), m), {});
const TEAM_OF = (seat) => seat % 2;          // seats 0&2 = team 0, seats 1&3 = team 1
const MIN_BID = 7;

function buildDeck() {
  const d = [];
  for (const s of SUITS) for (const r of RANKS) d.push({ suit: s, rank: r, id: r + s });
  return d;
}
function shuffle(a) {
  const arr = [...a];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
function sortHand(hand) {
  const order = { S: 0, H: 1, C: 2, D: 3 };
  return [...hand].sort((a, b) =>
    a.suit !== b.suit ? order[a.suit] - order[b.suit] : RANK_VALUE[b.rank] - RANK_VALUE[a.rank]
  );
}
function legalMovesBase(hand, trick) {
  if (trick.length === 0) return hand;
  const lead = trick[0].card.suit;
  const inSuit = hand.filter((c) => c.suit === lead);
  return inSuit.length ? inSuit : hand;
}
function bestPlayInTrick(trick, trump, trumpActive) {
  // Face-down cards can never win the trick.
  const eligible = trick.filter((p) => !p.faceDown);
  if (eligible.length === 0) return trick[0];
  let best = eligible[0];
  for (const play of eligible) {
    const c = play.card, bc = best.card;
    if (trumpActive) {
      const cT = c.suit === trump, bT = bc.suit === trump;
      if (cT && !bT) best = play;
      else if (cT === bT && c.suit === bc.suit && cardRankValue(play) > cardRankValue(best)) best = play;
    } else {
      if (c.suit === bc.suit && cardRankValue(play) > cardRankValue(best)) best = play;
    }
  }
  return best;
}
function trickWinner(trick, trump, trumpActive) {
  return bestPlayInTrick(trick, trump, trumpActive).seat;
}

// ---------------------------------------------------------------- rooms
const rooms = new Map();
function makeCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code;
  do { code = Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join(""); }
  while (rooms.has(code));
  return code;
}
function newRoom(code) {
  return {
    code,
    seats: [null, null, null, null],   // each player: { id, name, ws, connected }
    spectators: [],                    // watchers: { id, name, ws, connected }
    phase: "lobby",                    // lobby | bidding | pickTrump | playing | handover
    dealer: 0,
    hands: [[], [], [], []],
    pending: null,                     // { deck, idx, order } for the deferred 8-card deal
    // bidding: one round only, each player acts once
    bids: [null, null, null, null],    // number | "pass" | null
    highBid: null,                     // { seat, amount }
    bidTurn: 0,
    bidCount: 0,
    firstBidder: 0,
    // play
    trump: null,                       // suit only
    trumpCard: null,                   // exact hidden card; public only after reveal
    trumpCardId: null,
    trumpActive: false,
    trumpHolder: null,
    turn: 0,
    trick: [],
    lastTrick: null,
    pile: 0,
    lastWinnerSeat: null,
    liveTrickResolved: false,
    aceWonLastTrick: [false, false, false, false],
    tricksWon: [0, 0],
    scores: [0, 0],                    // net score: +bid if made, -2×bid if failed
    khoti: null,
    loserTeam: null,                   // team that lost the latest hand and must complete TKMKBSDA
    skipsDone: [false, false, false, false], // per-seat TKMKBSDA completion gate
    message: "Waiting for players\u2026",
    botSeq: 0,
    botTimer: null,
    // Bot intelligence uses only public play history plus each bot's own hand.
    botVoidSuits: [[], [], [], []],
    botTrickHistory: [],
    botPrivateDiscards: [[], [], [], []],
    botLastLeadSuit: [null, null, null, null],
  };
}
function seatedCount(room) { return room.seats.filter((s) => s && s.connected).length; }
function spectatorCount(room) { return room.spectators.filter((s) => s && s.connected).length; }
function humanSeatCount(room) { return room.seats.filter((s) => s && !s.bot && s.connected).length; }
function connectedCount(room) { return humanSeatCount(room) + spectatorCount(room); }
function isBotSeat(room, seat) { const p = room?.seats?.[seat]; return !!(p && p.bot); }
function teamName(team) { return team === 0 ? "Team 1" : "Team 2"; }
function nextSeatOnTeam(fromSeat, team) {
  for (let step = 1; step <= 4; step++) {
    const s = (fromSeat + step) % 4;
    if (TEAM_OF(s) === team) return s;
  }
  return (fromSeat + 1) % 4;
}
function firstBidderFor(room) {
  const margin = room.scores[0] - room.scores[1];
  if (margin > 0) return nextSeatOnTeam(room.dealer, 0);
  if (margin < 0) return nextSeatOnTeam(room.dealer, 1);
  return (room.dealer + 1) % 4;
}
function cardRankValue(play) {
  if (!play || !play.card) return 0;
  return play.zeroAce ? 0 : RANK_VALUE[play.card.rank];
}

function publicPlay(play) {
  if (!play) return play;
  if (play.faceDown) return { seat: play.seat, faceDown: true, card: null };
  return play;
}
function publicLastTrick(lastTrick) {
  if (!lastTrick) return null;
  return { winner: lastTrick.winner, trick: lastTrick.trick.map(publicPlay) };
}

function revealLockedTrumpIfOnlyCard(room, seat = room?.turn) {
  // If trump survives hidden until the final trick, the setter's selected card
  // becomes their only remaining card. Reveal and unlock it before legal moves
  // are calculated. Keeping this check inside legalMoveIds makes it work for
  // human players, bots, reconnects and any state-broadcast ordering.
  if (!room || room.phase !== "playing" || room.trumpActive) return false;
  if (room.trumpHolder == null || room.turn !== seat || seat !== room.trumpHolder) return false;

  const hand = room.hands[seat] || [];
  if (hand.length !== 1 || hand[0].id !== room.trumpCardId) return false;

  revealTrump(room, seat, false);
  const cardTxt = room.trumpCard
    ? `${room.trumpCard.rank}${room.trumpCard.suit}`
    : room.trump;
  room.message = `Final trick — hidden trump revealed automatically: ${cardTxt}.`;
  return true;
}

function legalMoveIds(room, seat) {
  if (room.phase !== "playing" || room.turn !== seat) return [];

  // Authoritative final-trick safeguard: never return an empty legal list
  // merely because the setter's last remaining card is the locked trump.
  revealLockedTrumpIfOnlyCard(room, seat);

  let hand = room.hands[seat];

  // The exact hidden trump card is locked in the bidder's hand until trump is revealed.
  if (!room.trumpActive && room.trumpCardId && seat === room.trumpHolder) {
    hand = hand.filter((c) => c.id !== room.trumpCardId);
  }

  const lead = room.trick.length ? room.trick[0].card.suit : null;
  if (!lead) return hand.map((c) => c.id);

  const inSuit = hand.filter((c) => c.suit === lead);
  if (inSuit.length) return inSuit.map((c) => c.id);

  // Defenders must cut with trump while trump is hidden if they are void and hold trump.
  const isDefender = room.trumpHolder != null && TEAM_OF(seat) !== TEAM_OF(room.trumpHolder);
  if (!room.trumpActive && room.trump && isDefender) {
    const myTrumps = hand.filter((c) => c.suit === room.trump);
    if (myTrumps.length) return myTrumps.map((c) => c.id);
  }

  // Bidding team void before reveal may play anything except the locked hidden trump card.
  return hand.map((c) => c.id);
}

// View sent to ONE player/spectator: public state + only that player's own hand.
function stateFor(room, seat, isSpectator = false) {
  const bidFloor = room.highBid ? room.highBid.amount + 1 : MIN_BID;
  return {
    type: "state",
    you: seat,
    isSpectator,
    code: room.code,
    phase: room.phase,
    players: room.seats.map((s) => (s ? { name: s.name, connected: s.connected, bot: !!s.bot } : null)),
    spectators: room.spectators.map((s) => ({ name: s.name, connected: s.connected })),
    handCounts: room.hands.map((h) => h.length),
    hand: seat != null && seat >= 0 ? room.hands[seat] : [],
    dealer: room.dealer,
    // bidding
    bids: room.bids,
    highBid: room.highBid,
    bidTurn: room.bidTurn,
    bidFloor,
    bidCount: room.bidCount,
    canBidNow: seat != null && room.phase === "bidding" && room.bidTurn === seat && room.bids[seat] == null,
    // trump: exact card is revealed publicly only after trump becomes active.
    trump: room.trumpActive ? room.trump : null,
    trumpCard: room.trumpActive ? room.trumpCard : null,
    trumpCardId: room.trumpActive || (seat != null && seat === room.trumpHolder) ? room.trumpCardId : null,
    trumpActive: room.trumpActive,
    trumpHolder: room.trumpHolder,
    isMyTrumpPick: seat != null && room.phase === "pickTrump" && room.trumpHolder === seat,
    // play
    turn: room.turn,
    trick: room.trick.map(publicPlay),
    lastTrick: publicLastTrick(room.lastTrick),
    pile: room.pile,
    tricksWon: room.tricksWon,
    scores: room.scores,
    khoti: room.khoti,
    loserTeam: room.loserTeam,
    skipsDone: room.skipsDone,
    message: room.message,
    legal: seat == null ? [] : legalMoveIds(room, seat),
    isMyTurn: seat != null && room.turn === seat && room.phase === "playing",
  };
}
function broadcast(room) {
  revealLockedTrumpIfOnlyCard(room, room.turn);
  room.seats.forEach((s, seat) => {
    if (s && s.connected && !s.bot && s.ws && s.ws.readyState === 1) s.ws.send(JSON.stringify(stateFor(room, seat, false)));
  });
  room.spectators.forEach((s) => {
    if (s && s.connected && s.ws && s.ws.readyState === 1) s.ws.send(JSON.stringify(stateFor(room, s.watchSeat ?? null, true)));
  });
  maybeScheduleBots(room);
}
function send(ws, obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }

// ---------------------------------------------------------------- dealing / flow
function startHand(room) {
  const deck = shuffle(buildDeck());
  const dealFirst = (room.dealer + 1) % 4;
  const bidFirst = firstBidderFor(room);
  const h = [[], [], [], []];
  let idx = 0;
  const order = [0, 1, 2, 3].map((i) => (dealFirst + i) % 4);
  for (const seat of order) for (let k = 0; k < 5; k++) h[seat].push(deck[idx++]);
  room.hands = h.map(sortHand);
  room.pending = { deck, idx, order };
  // reset per-hand state
  room.bids = [null, null, null, null];
  room.highBid = null;
  room.bidTurn = bidFirst;
  room.bidCount = 0;
  room.firstBidder = bidFirst;
  room.trump = null;
  room.trumpCard = null;
  room.trumpCardId = null;
  room.trumpActive = false;
  room.trumpHolder = null;
  room.trick = [];
  room.lastTrick = null;
  room.pile = 0;
  room.lastWinnerSeat = null;
  room.liveTrickResolved = false;
  room.aceWonLastTrick = [false, false, false, false];
  room.botVoidSuits = [[], [], [], []];
  room.botTrickHistory = [];
  room.botPrivateDiscards = [[], [], [], []];
  room.botLastLeadSuit = [null, null, null, null];
  room.tricksWon = [0, 0];
  room.khoti = null;
  room.loserTeam = null;
  room.skipsDone = [false, false, false, false];
  room.phase = "bidding";
  room.message = `${room.seats[bidFirst].name} bids first. One bidding round only.`;
  broadcast(room);
}

function dealRemainingNormal(room) {
  const { deck, idx, order } = room.pending;
  let i = idx;
  for (let round = 0; round < 2; round++) {
    for (const seat of order) {
      for (let k = 0; k < 4; k++) room.hands[seat].push(deck[i++]);
    }
  }
  room.hands = room.hands.map(sortHand);
}
function dealRemaining(room) {
  // All bids now use the standard remaining-card deal.
  // There are no special dealing rules for bid 8 or bid 10.
  return dealRemainingNormal(room);
}

function finishBidding(room, winnerSeat, amount) {
  room.trumpHolder = winnerSeat;
  room.highBid = { seat: winnerSeat, amount };
  room.phase = "pickTrump";
  room.turn = winnerSeat;
  room.message = `${room.seats[winnerSeat].name} won the bid at ${amount} and is choosing one hidden trump card\u2026`;
  broadcast(room);
}

function applyTrumpPick(room, cardId) {
  const card = room.hands[room.trumpHolder].find((c) => c.id === cardId);
  if (!card) return false;
  room.trump = card.suit;
  room.trumpCard = card;
  room.trumpCardId = card.id;
  dealRemaining(room);            // now everyone gets their full 13
  room.phase = "playing";
  room.turn = room.trumpHolder;   // bid winner leads
  room.message = `Trump card is hidden. ${room.seats[room.trumpHolder].name} leads. Bid: ${room.highBid.amount}.`;
  broadcast(room);
  return true;
}

function revealTrump(room, bySeat, mustCut = false) {
  room.trumpActive = true;
  room.lastWinnerSeat = null;     // consecutive-win count restarts under live trump
  const cardTxt = room.trumpCard ? `${room.trumpCard.rank}${room.trumpCard.suit}` : room.trump;
  room.message = mustCut
    ? `${room.seats[bySeat].name} couldn't follow — trump revealed: ${cardTxt}. Must cut.`
    : `${room.seats[bySeat].name} couldn't follow — trump revealed: ${cardTxt}.`;
}

function resolveTrick(room) {
  // Called when 4 cards are down. Pause so clients can see the full trick, then resolve.
  setTimeout(() => {
    const winningPlay = bestPlayInTrick(room.trick, room.trump, room.trumpActive);
    const winner = winningPlay.seat;
    const winnerWonWithAce = winningPlay.card?.rank === "A" && !winningPlay.zeroAce && !winningPlay.faceDown;
    const newPile = room.pile + 1;
    const scoopEligible = room.trumpActive && room.liveTrickResolved;
    const scoopTeam = scoopEligible && room.lastWinnerSeat !== null && winner === room.lastWinnerSeat
      ? TEAM_OF(winner) : null;
    const cardsLeft = room.hands.reduce((n, h) => n + h.length, 0);
    const handDone = cardsLeft === 0;
    const remainingTricks = Math.floor(cardsLeft / 4);

    let pileAfter = newPile;
    if (scoopTeam !== null) {
      room.tricksWon[scoopTeam] += newPile;
      pileAfter = 0;
      room.pile = 0;
      room.message = `${room.seats[winner].name} won 2 in a row — scooped ${newPile} trick${newPile > 1 ? "s" : ""} for ${teamName(scoopTeam)}.`;
    } else {
      room.pile = newPile;
      room.message = `${room.seats[winner].name} won the trick. Pile is now ${newPile}.`;
    }
    // After a scoop, reset consecutive-win tracking.
    // Otherwise the same player winning the next trick would incorrectly scoop again immediately.
    room.lastWinnerSeat = scoopTeam !== null ? null : winner;
    room.lastTrick = { trick: room.trick, winner };
    const leadSuitForBots = room.trick[0]?.card?.suit || null;
    room.botTrickHistory.push({
      winner,
      leadSuit: leadSuitForBots,
      trumpActive: room.trumpActive,
      plays: room.trick.map((p) => ({
        seat: p.seat,
        faceDown: !!p.faceDown,
        zeroAce: !!p.zeroAce,
        // A face-down card is not public information, so other bots do not get it.
        card: p.faceDown ? null : p.card,
      })),
    });
    if (room.botTrickHistory.length > 20) room.botTrickHistory.shift();
    room.trick = [];
    // Correct back-to-back Ace rule: only an Ace that actually wins the trick
    // creates the next-trick Ace penalty for that same player.
    room.aceWonLastTrick = [false, false, false, false];
    if (winnerWonWithAce) room.aceWonLastTrick[winner] = true;
    if (room.trumpActive) room.liveTrickResolved = true;

    if (handDone) {
      let finalTricks = [...room.tricksWon];
      if (scoopTeam === null && newPile > 0) finalTricks[TEAM_OF(winner)] += newPile;
      endHand(room, finalTricks, "all 13 tricks played");
      return;
    }

    const bidTeam = TEAM_OF(room.highBid.seat);

    // Early auto-end: bidding team has already banked enough tricks to make the bid.
    if (room.tricksWon[bidTeam] >= room.highBid.amount) {
      endHand(room, room.tricksWon, "bid reached");
      return;
    }

    // Early auto-end: bidders' best case = banked + live pile + remaining tricks.
    if (room.tricksWon[bidTeam] + pileAfter + remainingTricks < room.highBid.amount) {
      endHand(room, room.tricksWon, "bid no longer reachable");
      return;
    }
    room.turn = winner;
    broadcast(room);
  }, 1300);
}

function endHand(room, finalTricks, reason) {
  const bidTeam = TEAM_OF(room.highBid.seat);
  const made = finalTricks[bidTeam] >= room.highBid.amount;
  const ns = [...room.scores];
  const delta = made ? room.highBid.amount : -2 * room.highBid.amount;
  ns[bidTeam] += delta;
  room.scores = ns;
  room.tricksWon = finalTricks;
  room.phase = "handover";
  // The team that lost the hand must complete the TKMKBSDA gate before the next hand.
  room.loserTeam = made ? (1 - bidTeam) : bidTeam;
  room.skipsDone = [false, false, false, false];
  const bidderName = teamName(bidTeam);
  room.message = made
    ? `${bidderName} made the bid: ${finalTricks[bidTeam]} ≥ ${room.highBid.amount}. +${room.highBid.amount} points.`
    : `${bidderName} fell short: ${finalTricks[bidTeam]} of ${room.highBid.amount} (${reason}). −2× = ${delta} points.`;

  const margin = ns[0] - ns[1];
  if (Math.abs(margin) >= 52) {
    const winners = margin > 0 ? 0 : 1;
    const losers = 1 - winners;
    room.khoti = { winners, losers, margin: Math.abs(margin) };
  }
  broadcast(room);
}

function resetToLobby(room) {
  room.dealer = 0;
  room.hands = [[], [], [], []];
  room.pending = null;
  room.bids = [null, null, null, null];
  room.highBid = null;
  room.bidTurn = 0;
  room.bidCount = 0;
  room.firstBidder = 0;
  room.trump = null;
  room.trumpCard = null;
  room.trumpCardId = null;
  room.trumpActive = false;
  room.trumpHolder = null;
  room.turn = 0;
  room.trick = [];
  room.lastTrick = null;
  room.pile = 0;
  room.lastWinnerSeat = null;
  room.liveTrickResolved = false;
  room.aceWonLastTrick = [false, false, false, false];
  room.botVoidSuits = [[], [], [], []];
  room.botTrickHistory = [];
  room.botPrivateDiscards = [[], [], [], []];
  room.botLastLeadSuit = [null, null, null, null];
  room.tricksWon = [0, 0];
  room.scores = [0, 0];
  room.khoti = null;
  room.loserTeam = null;
  room.skipsDone = [false, false, false, false];
  room.phase = "lobby";
  room.message = seatedCount(room) < 4 ? `Waiting for players… (${seatedCount(room)}/4)` : "All four seated. Anyone can start.";
  broadcast(room);
}



// ---------------------------------------------------------------- bots
const BOT_NAMES = ["Babar Bot", "Nagma Bot", "Raja Bot", "Mirza Bot", "Sultan Bot", "Chaudhry Bot"];
function addBotToRoom(room) {
  if (!room || room.phase !== "lobby") return false;
  const seat = room.seats.findIndex((s) => s === null);
  if (seat === -1) return false;
  const name = BOT_NAMES[room.botSeq % BOT_NAMES.length];
  room.botSeq += 1;
  room.seats[seat] = {
    id: `bot_${room.code}_${seat}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name,
    ws: null,
    connected: true,
    bot: true,
  };
  room.message = seatedCount(room) < 4
    ? `Bot added. Waiting for players… (${seatedCount(room)}/4)`
    : "All four seated. Anyone can start.";
  return true;
}
function fillBots(room) {
  let added = 0;
  while (room && room.phase === "lobby" && seatedCount(room) < 4) {
    if (!addBotToRoom(room)) break;
    added += 1;
  }
  return added;
}
function cardStrength(card) {
  if (!card) return 0;
  return RANK_VALUE[card.rank] || 0;
}
function partnerOf(seat) { return (seat + 2) % 4; }
function opponentsOf(seat) { return [0, 1, 2, 3].filter((s) => TEAM_OF(s) !== TEAM_OF(seat)); }
function suitCounts(cards) {
  const counts = Object.fromEntries(SUITS.map((s) => [s, 0]));
  for (const c of cards || []) counts[c.suit] += 1;
  return counts;
}
function effectiveBotValue(room, seat, card) {
  if (!card) return 0;
  if (card.rank === "A" && room.aceWonLastTrick[seat]) return 0;
  return cardStrength(card);
}
function botKnowsTrump(room, seat) {
  return !!room.trumpActive || room.trumpHolder != null; // Same suit hint available to every seated human.
}
function knownTrumpSuit(room, seat) {
  return botKnowsTrump(room, seat) ? room.trump : null;
}
function isKnownVoid(room, seat, suit) {
  return !!(suit && room.botVoidSuits?.[seat]?.includes(suit));
}
function publicPlayedCards(room) {
  const cards = [];
  for (const hist of room.botTrickHistory || []) {
    for (const p of hist.plays || []) if (p.card) cards.push(p.card);
  }
  for (const p of room.trick || []) if (!p.faceDown && p.card) cards.push(p.card);
  return cards;
}
function higherUnseenCount(room, seat, card) {
  const ownIds = new Set((room.hands[seat] || []).map((c) => c.id));
  const seenIds = new Set(publicPlayedCards(room).map((c) => c.id));
  let count = 0;
  for (const rank of RANKS) {
    if (RANK_VALUE[rank] <= RANK_VALUE[card.rank]) continue;
    const id = rank + card.suit;
    if (!ownIds.has(id) && !seenIds.has(id)) count += 1;
  }
  return count;
}
function isTopRemaining(room, seat, card) {
  return effectiveBotValue(room, seat, card) > 0 && higherUnseenCount(room, seat, card) === 0 && !(room.hands[seat] || []).some(c => c.suit === card.suit && effectiveBotValue(room, seat, c) > effectiveBotValue(room, seat, card));
}
function suitLeadCount(room, suit) {
  return (room.botTrickHistory || []).filter((h) => h.leadSuit === suit).length;
}
function willBotPlayFaceDown(room, seat) {
  if (room.trumpActive || seat !== room.trumpHolder || room.trick.length === 0) return false;
  const lead = room.trick[0].card.suit;
  return !(room.hands[seat] || []).some((c) => c.suit === lead);
}
function botCandidateWins(room, seat, card) {
  const candidate = {
    seat,
    card,
    faceDown: willBotPlayFaceDown(room, seat),
    zeroAce: card.rank === "A" && room.aceWonLastTrick[seat],
  };
  const best = bestPlayInTrick([...room.trick, candidate], room.trump, botTrumpActive(room, seat));
  return best === candidate;
}
function currentWinningSeat(room) {
  if (!room.trick.length) return null;
  return bestPlayInTrick(room.trick, room.trump, room.trumpActive).seat;
}
function botTrumpActive(room, seat) {
  const lead = room.trick[0]?.card?.suit;
  return room.trumpActive || !!(lead && TEAM_OF(seat) !== TEAM_OF(room.trumpHolder) && !room.hands[seat].some(c => c.suit === lead));
}
// Estimate danger using only own cards, visible history and public void signals.
function botHold(room, seat, play, active) {
  const lead = room.trick[0]?.card?.suit || play.card.suit;
  const unseen = buildDeck().filter(c => !room.hands[seat].some(x => x.id === c.id) && !publicPlayedCards(room).some(x => x.id === c.id));
  let confidence = 1;
  for (let step = 1; step <= 3-room.trick.length; step++) {
    const other = (seat + step) % 4;
    if (TEAM_OF(other) === TEAM_OF(seat)) continue;
    const voidLead = isKnownVoid(room, other, lead);
    const threats = unseen.filter(c => {
      if (isKnownVoid(room, other, c.suit)) return false;
      if (!voidLead && c.suit !== lead && c.suit !== room.trump) return false;
      const p = {seat: other, card: c, zeroAce: c.rank === "A" && room.aceWonLastTrick[other]};
      const live = active || (TEAM_OF(other) !== TEAM_OF(room.trumpHolder) && c.suit !== lead);
      if (bestPlayInTrick([play,p], room.trump, live) !== p) return false;
      return c.suit === lead || (live && c.suit === room.trump);
    });
    let risk = 0;
    for (const c of threats) risk += c.suit === lead || voidLead ? 0.30 : 0.09;
    confidence *= Math.max(0.06, 1-Math.min(0.94,risk));
  }
  return confidence;
}
function discardScore(room, seat, card, { beforeReveal = false, defender = false } = {}) {
  const hand = room.hands[seat] || [];
  const counts = suitCounts(hand);
  const value = effectiveBotValue(room, seat, card);
  const trump = knownTrumpSuit(room, seat);
  let score = value * 5 + counts[card.suit] * 2.2;

  // A zero-value back-to-back Ace is an excellent discard.
  if (card.rank === "A" && room.aceWonLastTrick[seat]) score -= 45;
  // Preserve genuine controls and known trumps unless the situation demands them.
  if (isTopRemaining(room, seat, card)) score += 26;
  if (card.rank === "A") score += 16;
  else if (card.rank === "K") score += 9;
  if (trump && card.suit === trump) score += room.trumpActive ? 13 : 24;

  // Before reveal both sides shed weak cards from short suits. Defenders do it
  // more aggressively because becoming void is how they expose trump.
  if (beforeReveal) {
    score += counts[card.suit] * (defender ? 3.5 : 2.3);
    if (counts[card.suit] === 1) score -= defender ? 18 : 10;
    else if (counts[card.suit] === 2) score -= defender ? 8 : 4;
  }
  return score;
}
function chooseBotDiscard(room, seat, cards) {
  const biddingTeam = room.highBid ? TEAM_OF(room.highBid.seat) : null;
  const defender = biddingTeam != null && TEAM_OF(seat) !== biddingTeam;
  const beforeReveal = !room.trumpActive;
  return [...cards].sort((a, b) => {
    const diff = discardScore(room, seat, a, { beforeReveal, defender })
      - discardScore(room, seat, b, { beforeReveal, defender });
    return diff || effectiveBotValue(room, seat, a) - effectiveBotValue(room, seat, b);
  })[0];
}
function chooseControlCard(room, seat, suitCards) {
  const orderedHigh = [...suitCards].sort((a, b) => effectiveBotValue(room, seat, b) - effectiveBotValue(room, seat, a));
  const orderedLow = [...orderedHigh].reverse();
  const sure = orderedHigh.find((c) => isTopRemaining(room, seat, c));
  if (sure) return sure;
  const efficient = orderedHigh.find((c) => effectiveBotValue(room, seat, c) >= 10 && higherUnseenCount(room, seat, c) <= 1);
  return efficient || orderedLow[0];
}
function choosePreRevealLead(room, seat, cards) {
  const hand = room.hands[seat] || [];
  const counts = suitCounts(hand);
  const partner = partnerOf(seat);
  const biddingTeam = TEAM_OF(room.highBid.seat);
  const defender = TEAM_OF(seat) !== biddingTeam;
  const opponents = opponentsOf(seat);
  const partnerSignal = room.botLastLeadSuit?.[partner] || null;
  const knownTrump = knownTrumpSuit(room, seat);

  const bySuit = new Map();
  for (const card of cards) {
    if (!bySuit.has(card.suit)) bySuit.set(card.suit, []);
    bySuit.get(card.suit).push(card);
  }

  let bestSuit = null;
  let bestScore = -Infinity;
  for (const [suit, suitCards] of bySuit) {
    let score = 0;
    const count = counts[suit];
    const led = suitLeadCount(room, suit);

    if (defender) {
      // Defenders coordinate on short suits. Returning a partner's lead or
      // leading a suit the partner is already void in accelerates revelation.
      score += 54 / Math.max(1, count);
      if (count === 1) score += 34;
      else if (count === 2) score += 18;
      if (partnerSignal === suit) score += 42;
      if (isKnownVoid(room, partner, suit)) score += 85;
      // Do not give the bidding team free discards when both opponents are known void.
      score -= opponents.filter((o) => isKnownVoid(room, o, suit)).length * 18;
      score -= led * 5;
    } else {
      // Trump-setting team rotates safe suits. Avoid suits defenders have
      // publicly shown short/void in and avoid repeatedly draining one suit.
      score += 36 / Math.max(1, count);
      score -= led * 17;
      score -= opponents.filter((o) => isKnownVoid(room, o, suit)).length * 90;
      score -= opponents.filter((o) => room.botLastLeadSuit?.[o] === suit).length * 22;
      if (knownTrump && suit === knownTrump) score -= 48;
      if (isKnownVoid(room, partner, suit)) score += 8;
    }

    const bestControl = chooseControlCard(room, seat, suitCards);
    if (bestControl && isTopRemaining(room, seat, bestControl)) score += 14;
    if (score > bestScore) { bestScore = score; bestSuit = suit; }
  }

  const suitCards = bySuit.get(bestSuit) || cards;
  return chooseControlCard(room, seat, suitCards);
}
function choosePostRevealLead(room, seat, cards) {
  const partner = partnerOf(seat);
  const biddingTeam = TEAM_OF(room.highBid.seat);
  const myTeam = TEAM_OF(seat);
  const trumpCards = cards.filter((c) => c.suit === room.trump);
  const nonTrump = cards.filter((c) => c.suit !== room.trump);
  const need = Math.max(0, room.highBid.amount - room.tricksWon[biddingTeam]);
  const opponents = opponentsOf(seat);

  // Winning the next live trick after your own previous win scoops the pile.
  // Lead the strongest reliable control rather than a random high card.
  if (room.lastWinnerSeat === seat) {
    const certainTrump = [...trumpCards]
      .sort((a, b) => effectiveBotValue(room, seat, b) - effectiveBotValue(room, seat, a))
      .find((c) => isTopRemaining(room, seat, c));
    if (certainTrump) return certainTrump;
    const certain = [...cards]
      .sort((a, b) => effectiveBotValue(room, seat, b) - effectiveBotValue(room, seat, a))
      .find((c) => isTopRemaining(room, seat, c));
    if (certain) return certain;
  }

  // If partner is known void in a suit, lead that suit so the partner can cut
  // or discard intelligently. Prefer a low card so we do not waste a control.
  const partnerCutSuit = SUITS.find((s) => s !== room.trump && isKnownVoid(room, partner, s) && cards.some((c) => c.suit === s));
  if (partnerCutSuit) {
    return [...cards.filter((c) => c.suit === partnerCutSuit)]
      .sort((a, b) => effectiveBotValue(room, seat, a) - effectiveBotValue(room, seat, b))[0];
  }

  // Bidding side draws trump when it has control or urgently needs tricks.
  if (trumpCards.length && myTeam === biddingTeam) {
    const topTrump = [...trumpCards].sort((a, b) => effectiveBotValue(room, seat, b) - effectiveBotValue(room, seat, a))[0];
    if (isTopRemaining(room, seat, topTrump) || need <= room.pile + 3 || trumpCards.length >= 3) return topTrump;
  }

  // Defenders use a top trump to seize control, but do not burn a weak trump lead.
  if (trumpCards.length && myTeam !== biddingTeam) {
    const topTrump = [...trumpCards].sort((a, b) => effectiveBotValue(room, seat, b) - effectiveBotValue(room, seat, a))[0];
    if (isTopRemaining(room, seat, topTrump) && room.pile >= 1) return topTrump;
  }

  const sureWinner = [...nonTrump]
    .sort((a, b) => effectiveBotValue(room, seat, b) - effectiveBotValue(room, seat, a))
    .find((c) => isTopRemaining(room, seat, c) && !opponents.some((o) => isKnownVoid(room, o, c.suit)));
  if (sureWinner) return sureWinner;
  return chooseBotDiscard(room, seat, cards);
}
function chooseHeuristicBid(room, seat) {
  const floor = room.highBid ? room.highBid.amount + 1 : MIN_BID;
  if (floor > 13) return "pass";
  const hand = room.hands[seat] || [];
  const counts = suitCounts(hand);
  let bestSuitPower = 0;
  for (const suit of SUITS) {
    const suited = hand.filter((c) => c.suit === suit);
    const honors = suited.reduce((n, c) => n + Math.max(0, cardStrength(c) - 9), 0);
    const controls = suited.filter((c) => c.rank === "A" || c.rank === "K").length;
    bestSuitPower = Math.max(bestSuitPower, suited.length * 2.4 + honors * 0.8 + controls * 2.2);
  }
  const aces = hand.filter((c) => c.rank === "A").length;
  const kings = hand.filter((c) => c.rank === "K").length;
  const queens = hand.filter((c) => c.rank === "Q").length;
  const voidPotential = Object.values(counts).filter((n) => n <= 1).length;
  const evaluation = bestSuitPower + aces * 2.8 + kings * 1.5 + queens * 0.7 + voidPotential * 0.45;
  let ceiling = Math.min(10, 6 + Math.floor(evaluation / 12));

  // Do not casually outbid a partner in the one-round auction.
  if (room.highBid && TEAM_OF(room.highBid.seat) === TEAM_OF(seat)) {
    if (ceiling <= room.highBid.amount + 1) return "pass";
  }
  return floor <= ceiling ? floor : "pass";
}
function chooseHeuristicTrump(room, seat) {
  const hand = room.hands[seat] || [];
  if (!hand.length) return null;
  const suits = SUITS.map((suit) => {
    const cards = hand.filter((c) => c.suit === suit);
    const honors = cards.reduce((n, c) => n + Math.max(0, cardStrength(c) - 9), 0);
    const controls = cards.filter((c) => c.rank === "A" || c.rank === "K").length;
    const sequence = cards.filter((c) => cardStrength(c) >= 10).length;
    return { suit, cards, score: cards.length * 8 + honors * 2 + controls * 7 + sequence * 2 };
  }).filter((x) => x.cards.length);
  suits.sort((a, b) => b.score - a.score || b.cards.length - a.cards.length);
  const chosenSuit = suits[0];

  // The selected exact card is locked before reveal. Lock the weakest card in
  // the strongest suit, preserving A/K/Q as playable controls.
  const lowest = [...chosenSuit.cards].sort((a, b) => cardStrength(a) - cardStrength(b))[0];
  return lowest?.id || chosenSuit.cards[0]?.id || null;
}
function chooseHeuristicCard(room, seat) {
  const ids = legalMoveIds(room, seat);
  const cards = room.hands[seat].filter(c => ids.includes(c.id));
  if (!cards.length) return null;
  if (cards.length === 1) return cards[0].id;
  if (willBotPlayFaceDown(room, seat)) return chooseBotDiscard(room, seat, cards).id;
  const active = botTrumpActive(room, seat);
  const team = TEAM_OF(seat);
  const bidTeam = TEAM_OF(room.highBid.seat);
  const need = room.highBid.amount - room.tricksWon[bidTeam];
  const urgent = need <= room.pile + 1 || room.pile >= 3;
  const preferred = !room.trick.length ? (active ? choosePostRevealLead(room, seat, cards) : choosePreRevealLead(room, seat, cards)) : null;
  let best = null, bestScore = -Infinity;
  for (const card of cards) {
    const candidate = {seat, card, zeroAce: card.rank === "A" && room.aceWonLastTrick[seat]};
    const winner = bestPlayInTrick([...room.trick,candidate], room.trump, active);
    const ours = TEAM_OF(winner.seat) === team;
    const hold = botHold(room, seat, winner, active);
    const scoop = active && room.trumpActive && room.liveTrickResolved && winner.seat === room.lastWinnerSeat;
    const value = 45 + room.pile * 9 + (urgent ? 25 : 0);
    let score = (ours ? hold : -(1-hold)*0.1-hold) * value;
    if (scoop) score += (ours ? 1 : -1) * hold * (35 + room.pile * 18);
    if (winner === candidate && active && !scoop) {
      const controls = room.hands[seat].filter(c => c.id !== card.id && c.rank !== "A" && isTopRemaining(room, seat, c));
      score += hold * Math.min(20, controls.length * 8);
    }
    score -= discardScore(room, seat, card, {beforeReveal: !active, defender: team !== bidTeam}) * 0.25;
    if (preferred?.id === card.id) score += 12;
    // Do not spend a trump to overtake a secure partner, but protect a vulnerable one.
    if (winner === candidate && room.trick.length) {
      const previous = bestPlayInTrick(room.trick, room.trump, active);
      if (TEAM_OF(previous.seat) === team) score -= 8;
    }
    if (score > bestScore) { bestScore = score; best = card; }
  }
  return best.id;
}
// ===== Expert search: sampled hidden deals, full-hand rollouts =====
// Only the information available to the acting player is used to construct worlds.
const EX_DECK = buildDeck();
const EX_RANK = c => RANK_VALUE[c.rank];
const EX_TEAM = s => s % 2;
// Selected by paired self-play; validated on separate seeded deals.
const EX_DEFAULT = {hold: 1, cost: 1.5, lead: 1, scoop: 1.6};
function exShuffle(a, rng) {
  a = a.slice(); for(let i=a.length-1;i>0;i--){const j=Math.floor(rng()*(i+1));[a[i],a[j]]=[a[j],a[i]];} return a;
}
function exWorld(room, seat, rng=Math.random) {
  const own=room.hands[seat].slice(), holder=room.trumpHolder, trump=room.trump;
  const seen=new Set(own.map(c=>c.id)), slots=[], fixed=[[],[],[],[]];
  fixed[seat]=own;
  const ownDiscards=new Map((room.botPrivateDiscards?.[seat]||[]).map(d=>[d.trick,d.card]));
  const voids=[[],[],[],[]];
  // Reconstruct when a void became known. Hidden discards are separate unknown slots.
  const history=room.botTrickHistory||[];
  const all=[...history.map(h=>h.plays),room.trick];
  for(let t=0;t<all.length;t++){
    const plays=all[t], lead=plays[0]?.card?.suit;
    for(const p of plays){
      if(p.faceDown){
        if(p.seat===seat && ownDiscards.has(t)){seen.add(ownDiscards.get(t).id);continue;}
        slots.push({seat:p.seat,dead:true,exclude:[...voids[p.seat],...(lead?[lead]:[])]});
        if(lead&&!voids[p.seat].includes(lead))voids[p.seat].push(lead);
      } else if(p.card){
        seen.add(p.card.id);
        // A locked trump can be the only lead-suit card held by the setter.
        const wasLive=t<history.length?history[t].trumpActive:room.trumpActive;
        if(lead&&p.card.suit!==lead&&!(p.seat===holder&&lead===trump&&!wasLive)&&!voids[p.seat].includes(lead))voids[p.seat].push(lead);
      }
    }
  }
  const exact=room.trumpActive||seat===holder?room.trumpCardId:null;
  const publicVoid=(room.botVoidSuits||[[],[],[],[]]).map((v,s)=>[...new Set([...v,...voids[s]])]);
  // Server's explicit void observations are authoritative; derived observations
  // can be ambiguous around the locked card and are used only for dead slots.
  for(let s=0;s<4;s++)publicVoid[s]=(room.botVoidSuits?.[s]||[]).slice();
  let locked=exact?EX_DECK.find(c=>c.id===exact):null;
  const unknown=EX_DECK.filter(c=>!seen.has(c.id));
  if(locked&&!seen.has(locked.id)&&holder!==seat){fixed[holder].push(locked);unknown.splice(unknown.findIndex(c=>c.id===locked.id),1);}
  if(!room.trumpActive&&!locked){
    const options=unknown.filter(c=>c.suit===trump);
    if(!options.length)return null;
    // Hidden trump is usually a low card, but every possible rank remains eligible.
    const weighted=options.flatMap(c=>Array(Math.max(1,Math.round((15-EX_RANK(c))/3))).fill(c));
    locked=weighted[Math.floor(rng()*weighted.length)];
    fixed[holder].push(locked);unknown.splice(unknown.indexOf(locked),1);
  }
  for(let s=0;s<4;s++)if(s!==seat){
    const n=room.hands[s].length-fixed[s].length;
    if(n<0)return null;
    for(let i=0;i<n;i++)slots.push({seat:s,dead:false,exclude:publicVoid[s]});
  }
  if(slots.length!==unknown.length)return null;
  // Randomized bipartite matching satisfies hand sizes and all known voids.
  const shuffled=exShuffle(unknown,rng), order=exShuffle(slots,rng);
  const edges=order.map(slot=>exShuffle(shuffled.map((c,i)=>slot.exclude.includes(c.suit)?-1:i).filter(i=>i>=0),rng));
  const assigned=Array(shuffled.length).fill(-1);
  function augment(i,visited){for(const j of edges[i]){if(visited[j])continue;visited[j]=true;if(assigned[j]<0||augment(assigned[j],visited)){assigned[j]=i;return true;}}return false;}
  for(const i of order.map((_,i)=>i).sort((a,b)=>edges[a].length-edges[b].length))if(!augment(i,[]))return null;
  for(let j=0;j<assigned.length;j++){const slot=order[assigned[j]];if(!slot.dead)fixed[slot.seat].push(shuffled[j]);}
  const visible=new Set();for(const plays of all)for(const p of plays)if(!p.faceDown&&p.card)visible.add(p.card.id);
  return {hands:fixed, trump, lock:locked?.id||exact, holder, active:room.trumpActive, live:room.liveTrickResolved,
    last:room.lastWinnerSeat, ace:room.aceWonLastTrick.slice(), turn:seat,
    trick:room.trick.map(p=>({seat:p.seat,card:p.faceDown?null:p.card,faceDown:p.faceDown,zeroAce:p.zeroAce})),
    pile:room.pile, won:room.tricksWon.slice(), bid:room.highBid.amount, voids:publicVoid, visible, done:false};
}
function exClone(s){return {...s,hands:s.hands.map(h=>h.slice()),ace:s.ace.slice(),trick:s.trick.slice(),won:s.won.slice(),voids:s.voids.map(v=>v.slice()),visible:new Set(s.visible)};}
function exReveal(s){s.active=true;s.last=null;}
function exLegal(s){
  const seat=s.turn, hand=s.hands[seat];
  if(!s.active&&seat===s.holder&&hand.length===1&&hand[0].id===s.lock)exReveal(s);
  const cards=!s.active&&seat===s.holder?hand.filter(c=>c.id!==s.lock):hand;
  const lead=s.trick[0]?.card?.suit;
  if(!lead)return cards;
  const follow=cards.filter(c=>c.suit===lead);if(follow.length)return follow;
  if(!s.active&&EX_TEAM(seat)!==EX_TEAM(s.holder)){const tr=cards.filter(c=>c.suit===s.trump);if(tr.length)return tr;}
  return cards;
}
function exPreview(s,c){
  const seat=s.turn,lead=s.trick[0]?.card?.suit;
  const voidLead=!!lead&&!s.hands[seat].some(x=>x.suit===lead);
  const active=s.active||(voidLead&&EX_TEAM(seat)!==EX_TEAM(s.holder));
  const play={seat,card:c,faceDown:voidLead&&!s.active&&seat===s.holder,zeroAce:c.rank==='A'&&s.ace[seat]};
  return {play,active,winner:bestPlayInTrick([...s.trick,play],s.trump,active),voidLead};
}
function exApply(s,c){
  const {play,active,voidLead}=exPreview(s,c),seat=s.turn;
  if(voidLead){const lead=s.trick[0].card.suit;if(!s.voids[seat].includes(lead))s.voids[seat].push(lead);}
  if(active&&!s.active)exReveal(s);
  s.hands[seat]=s.hands[seat].filter(x=>x.id!==c.id);s.trick.push(play);if(!play.faceDown)s.visible.add(c.id);
  if(s.trick.length<4){s.turn=(seat+1)%4;return;}
  const p=bestPlayInTrick(s.trick,s.trump,s.active),w=p.seat;
  s.pile++;
  const scoop=s.active&&s.live&&s.last===w;
  if(scoop){s.won[EX_TEAM(w)]+=s.pile;s.pile=0;}
  s.last=scoop?null:w;s.ace=[false,false,false,false];s.ace[w]=p.card.rank==='A'&&!p.zeroAce;
  if(s.active)s.live=true;
  s.trick=[];s.turn=w;
  const left=s.hands.reduce((n,h)=>n+h.length,0)/4,team=EX_TEAM(s.holder);
  if(left===0){s.won[EX_TEAM(w)]+=s.pile;s.pile=0;s.done=true;}
  else if(s.won[team]>=s.bid||s.won[team]+s.pile+left<s.bid)s.done=true;
}
function exPolicy(s,cards,w=EX_DEFAULT){
  if(cards.length===1)return cards[0];
  const seat=s.turn,team=EX_TEAM(seat),partner=(seat+2)%4,def=team!==EX_TEAM(s.holder),hand=s.hands[seat];
  const own=new Set(hand.map(c=>c.id)),counts=suitCounts(hand),lead=s.trick[0]?.card?.suit;
  const unseen={};for(const suit of SUITS)unseen[suit]=EX_DECK.filter(c=>c.suit===suit&&!own.has(c.id)&&!s.visible.has(c.id));
  let best=cards[0],bestScore=-Infinity;
  for(const c of cards){
    const {play,active,winner}=exPreview(s,c),ours=EX_TEAM(winner.seat)===team,rank=play.zeroAce?0:EX_RANK(c);
    const led=lead||c.suit,wr=winner.zeroAce?0:EX_RANK(winner.card);let risk=0;
    for(let k=1;k<=3-s.trick.length;k++){
      const o=(seat+k)%4;if(EX_TEAM(o)!==(ours?1-team:team))continue;
      if(!s.voids[o].includes(led)&&winner.card.suit===led)risk+=unseen[led].filter(x=>EX_RANK(x)>wr&&!(x.rank==='A'&&s.ace[o])).length*0.15;
      if(winner.card.suit===s.trump&&active){if(!s.voids[o].includes(s.trump))risk+=unseen[s.trump].filter(x=>EX_RANK(x)>wr).length*(led===s.trump?0.12:0.06);}
      else if((active||EX_TEAM(o)!==EX_TEAM(s.holder))&&led!==s.trump&&!s.voids[o].includes(s.trump))risk+=unseen[s.trump].length*(s.voids[o].includes(led)?0.16:0.025);
    }
    const hold=Math.max(0.08,1-Math.min(.92,risk));
    const value=26+s.pile*5;let score=(ours?hold:-(hold))*value*w.hold;
    if(active&&s.active&&s.live&&s.last===winner.seat)score+=(ours?1:-1)*hold*(22+s.pile*8)*w.scoop;
    if(winner.seat===seat&&active&&s.last!==seat){const controls=hand.filter(x=>x.id!==c.id&&x.rank!=='A'&&!unseen[x.suit].some(y=>EX_RANK(y)>EX_RANK(x))).length;score+=Math.min(16,controls*5)*hold*w.scoop;}
    let cost=rank*.85+(c.suit===s.trump?5:0)+(rank>=12?3:0)+(!unseen[c.suit].some(x=>EX_RANK(x)>rank)&&rank>0?5:0);
    if(play.zeroAce)cost-=4;
    if(!lead){
      if(!active){score+=(def?8/counts[c.suit]:-4*([0,1,2,3].filter(o=>EX_TEAM(o)!==team&&s.voids[o].includes(c.suit)).length))*w.lead;}
      else if(c.suit!==s.trump&&s.voids[partner].includes(c.suit))score+=5*w.lead;
    }
    if(s.trick.length&&winner.seat===seat&&EX_TEAM(bestPlayInTrick(s.trick,s.trump,active).seat)===team)cost+=4;
    score-=cost*w.cost;
    if(score>bestScore){bestScore=score;best=c;}
  }
  return best;
}
function exRoll(s,w=EX_DEFAULT){let steps=0;while(!s.done&&steps++<52){const cards=exLegal(s);if(!cards.length)return null;exApply(s,exPolicy(s,cards,w));}return s.done?s:null;}
function exUtility(s,team,scores=[0,0]){
  const bidder=EX_TEAM(s.holder),made=s.won[bidder]>=s.bid,delta=(made?s.bid:-2*s.bid)*(bidder===team?1:-1);
  const margin=scores[team]-scores[1-team]+delta;
  // Match-winning / losing contracts dominate, then net score. Tiny trick tie-break.
  return delta+(margin>=52?35:margin<=-52?-35:0)+.025*(s.won[team]-s.won[1-team]);
}
function exEndgame(s,team,scores){
  if(s.done)return exUtility(s,team,scores);
  const cards=exLegal(s),maximize=EX_TEAM(s.turn)===team;
  let value=maximize?-Infinity:Infinity;
  for(const c of cards){const child=exClone(s);exApply(child,c);const v=exEndgame(child,team,scores);value=maximize?Math.max(value,v):Math.min(value,v);}
  return value;
}
function exSearchCard(room,seat,{samples=40,rng=Math.random,weights=EX_DEFAULT}={}){
  const ids=legalMoveIds(room,seat);if(ids.length<=1)return ids[0]||null;
  const cards=room.hands[seat].filter(c=>ids.includes(c.id)), sums=cards.map(()=>0);let n=0;
  for(let tries=0;tries<samples*4&&n<samples;tries++){
    const base=exWorld(room,seat,rng);if(!base)continue;
    const results=cards.map(c=>{const s=exClone(base);if(!exLegal(s).some(x=>x.id===c.id))return null;exApply(s,c);if(s.hands.reduce((n,h)=>n+h.length,0)<=7)return exEndgame(s,EX_TEAM(seat),room.scores);const end=exRoll(s,weights);return end?exUtility(end,EX_TEAM(seat),room.scores):null;});
    if(results.some(x=>x===null))continue;
    results.forEach((v,i)=>sums[i]+=v);n++;
  }
  if(!n)return chooseHeuristicCard(room,seat);
  // On equal outcomes preserve the heuristic preference as a tie breaker.
  const fallback=chooseHeuristicCard(room,seat);
  let best=0;for(let i=1;i<cards.length;i++)if(sums[i]>sums[best]+1e-8||(Math.abs(sums[i]-sums[best])<1e-8&&cards[i].id===fallback))best=i;
  return cards[best].id;
}
function exFresh(hands,holder,card,bid){return {hands:hands.map(h=>h.slice()),trump:card.suit,lock:card.id,holder,active:false,live:false,last:null,ace:[false,false,false,false],turn:holder,trick:[],pile:0,won:[0,0],bid,voids:[[],[],[],[]],visible:new Set(),done:false};}
function exDeal(room,seat,rng){const own=room.hands[seat].slice(),ids=new Set(own.map(c=>c.id)),deck=exShuffle(EX_DECK.filter(c=>!ids.has(c.id)),rng);const first=[[],[],[],[]];first[seat]=own;for(let s=0;s<4;s++)if(s!==seat)first[s]=deck.splice(0,5);const hands=first.map(h=>h.concat(deck.splice(0,8)));return {first,hands};}
function exSearchTrump(room,seat,{samples=48,rng=Math.random,weights=EX_DEFAULT}={}){
  const candidates=room.hands[seat],sum=candidates.map(()=>0);
  for(let i=0;i<samples;i++){const {hands}=exDeal(room,seat,rng);candidates.forEach((c,j)=>{const end=exRoll(exFresh(hands,seat,c,room.highBid.amount),weights);sum[j]+=end?exUtility(end,EX_TEAM(seat),room.scores):0;});}
  return candidates[sum.indexOf(Math.max(...sum))]?.id||chooseHeuristicTrump(room,seat);
}
function exSearchBid(room,seat,{samples=64,rng=Math.random,weights=EX_DEFAULT}={}){
  const floor=room.highBid?room.highBid.amount+1:7;if(floor>13)return 'pass';
  const choices=['pass',...Array.from({length:14-floor},(_,i)=>floor+i)],sum=choices.map(()=>0);
  for(let i=0;i<samples;i++){
    const {first,hands}=exDeal(room,seat,rng);
    const trumps=first.map((h,s)=>h.find(c=>c.id===chooseHeuristicTrump({hands:first},s)));
    choices.forEach((amount,j)=>{
      let high=amount==='pass'?room.highBid:{seat,amount};
      for(let step=1;step<4-room.bidCount;step++){const p=(seat+step)%4,a=chooseHeuristicBid({hands:first,highBid:high},p);if(a!=='pass')high={seat:p,amount:a};}
      high=high||{seat:room.firstBidder,amount:7};
      const end=exRoll(exFresh(hands,high.seat,trumps[high.seat],high.amount),weights);
      sum[j]+=end?exUtility(end,EX_TEAM(seat),room.scores):0;
    });
  }
  // Require a modest edge over passing to reduce noisy overbids.
  let best=0;for(let i=1;i<choices.length;i++)if(sum[i]>sum[best]+(best===0?samples*.6:0))best=i;
  return choices[best];
}
function chooseBotCard(room,seat){return exSearchCard(room,seat,{samples:EX_SAMPLES});}
function chooseBotTrump(room,seat){return exSearchTrump(room,seat,{samples:EX_SAMPLES});}
function chooseBotBid(room,seat){return exSearchBid(room,seat,{samples:Math.max(EX_SAMPLES,48)});}
const EX_SAMPLES=Math.max(8,Math.min(160,Number(process.env.RANG_AI_SAMPLES)||64));
// ===== End expert search =====

function runBotTurn(code) {
  const room = rooms.get(code);
  if (!room) return;
  room.botTimer = null;
  if (room.phase === "bidding" && isBotSeat(room, room.bidTurn)) {
    handleBot(room, room.bidTurn, { type: "bid", amount: chooseBotBid(room, room.bidTurn) });
    return;
  }
  if (room.phase === "pickTrump" && isBotSeat(room, room.trumpHolder)) {
    const cardId = chooseBotTrump(room, room.trumpHolder);
    if (cardId) handleBot(room, room.trumpHolder, { type: "pickTrump", cardId });
    return;
  }
  if (room.phase === "playing" && room.trick.length < 4 && isBotSeat(room, room.turn)) {
    const cardId = chooseBotCard(room, room.turn);
    if (cardId) handleBot(room, room.turn, { type: "play", cardId });
    return;
  }
  if (room.phase === "handover" && room.loserTeam != null && !room.khoti) {
    const loserSeats = [0, 1, 2, 3].filter((s) => TEAM_OF(s) === room.loserTeam);
    let changed = false;
    for (const s of loserSeats) {
      if (isBotSeat(room, s) && !room.skipsDone[s]) {
        room.skipsDone[s] = true;
        changed = true;
      }
    }
    const allSkipped = loserSeats.every((s) => room.skipsDone[s]);
    if (changed) broadcast(room);
    if (allSkipped && loserSeats.every((s) => isBotSeat(room, s))) {
      setTimeout(() => {
        const r = rooms.get(code);
        if (!r || r.phase !== "handover" || r.khoti) return;
        r.dealer = (r.dealer + 1) % 4;
        startHand(r);
      }, 900);
    }
  }
}
function scheduleBot(room, delay = 650) {
  if (!room) return;
  clearTimeout(room.botTimer);
  room.botTimer = setTimeout(() => runBotTurn(room.code), delay + Math.floor(Math.random() * 450));
}
function maybeScheduleBots(room) {
  if (!room) return;
  if (room.phase === "bidding" && isBotSeat(room, room.bidTurn)) return scheduleBot(room);
  if (room.phase === "pickTrump" && isBotSeat(room, room.trumpHolder)) return scheduleBot(room, 750);
  if (room.phase === "playing" && room.trick.length < 4 && isBotSeat(room, room.turn)) return scheduleBot(room, 700);
  if (room.phase === "handover" && room.loserTeam != null) return scheduleBot(room, 500);
}
function handleBot(room, seat, msg) {
  handle({ roomCode: room.code, seat, playerId: room.seats[seat]?.id, isSpectator: false }, msg);
}

// ---------------------------------------------------------------- websocket
const wss = new WebSocketServer({ server });
wss.on("connection", (ws) => {
  ws.roomCode = null; ws.seat = null; ws.playerId = null; ws.isSpectator = false;
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("message", (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m && m.type === "ping") { ws.isAlive = true; try { ws.send(JSON.stringify({ type: "pong" })); } catch {} return; }
    handle(ws, m);
  });
  ws.on("close", () => {
    const room = rooms.get(ws.roomCode);
    if (!room) return;
    if (ws.isSpectator) {
      const sp = room.spectators.find((x) => x && x.id === ws.playerId && x.ws === ws);
      if (sp) sp.connected = false;
    } else if (ws.seat != null) {
      const s = room.seats[ws.seat];
      // Only react if THIS socket is still the one in the seat (a reconnect may have replaced it).
      if (s && s.ws === ws) {
        s.connected = false;
        // Grace period: don't spam "disconnected" — auto-reconnect usually restores within seconds.
        setTimeout(() => {
          const r = rooms.get(ws.roomCode);
          if (!r) return;
          const seat = r.seats[ws.seat];
          if (seat && seat.ws === ws && !seat.connected) {
            r.message = `${seat.name} disconnected — waiting for them to rejoin…`;
            broadcast(r);
          }
        }, 4000);
      }
    }
    setTimeout(() => {
      const r = rooms.get(ws.roomCode);
      if (r && connectedCount(r) === 0) rooms.delete(ws.roomCode);
    }, 120000);
  });
});

// Heartbeat: ping every 25s; a socket that misses a round-trip is terminated so it can reconnect.
const heartbeat = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) { try { ws.terminate(); } catch {} return; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  });
}, 25000);
wss.on("close", () => clearInterval(heartbeat));

function joinRoom(ws, room, name, playerId) {
  if (room.phase !== "lobby") return send(ws, { type: "error", message: "That game has already started." });
  const seat = room.seats.findIndex((s) => s === null);
  if (seat === -1) return send(ws, { type: "error", message: "Room is full (4 players)." });
  if (playerId && (room.spectators.some(s => s.id === playerId) || room.seats.some(s => s && s.id === playerId))) return send(ws, {type:"error", message:"Already registered in this room. Reconnect instead."});
  const id = playerId || Math.random().toString(36).slice(2);
  room.seats[seat] = { id, name: String(name).slice(0, 16), ws, connected: true };
  ws.roomCode = room.code; ws.seat = seat; ws.playerId = id; ws.isSpectator = false;
  send(ws, { type: "joined", code: room.code, seat, playerId: id, isSpectator: false });
  room.message = seatedCount(room) < 4
    ? `Waiting for players… (${seatedCount(room)}/4)`
    : "All four seated. Anyone can start.";
  broadcast(room);
}

function joinSpectator(ws, room, name, playerId) {
  if (playerId && room.seats.some(s => s && s.id === playerId)) return send(ws, {type:"error", message:"Players cannot spectate their own room."});
  const id = playerId || Math.random().toString(36).slice(2);
  let existing = room.spectators.find((s) => s.id === id);
  if (!existing) {
    existing = { id, watchSeat: null, name: String(name).slice(0, 16), ws, connected: true };
    room.spectators.push(existing);
  } else {
    existing.name = String(name || existing.name || "Spectator").slice(0, 16);
    existing.ws = ws;
    existing.connected = true;
  }
  ws.roomCode = room.code; ws.seat = null; ws.playerId = id; ws.isSpectator = true;
  send(ws, { type: "joined", code: room.code, seat: null, playerId: id, isSpectator: true });
  broadcast(room);
}

function handle(ws, msg) {
  const room = rooms.get(ws.roomCode);
  if (!msg || typeof msg.type !== "string") return;
  if (ws.isSpectator && !["choosePerspective", "requestTrumpHighlight"].includes(msg.type)) return;
  if (room && ws.seat != null && ["join", "spectate", "rejoin", "create", "createBots"].includes(msg.type)) return;
  switch (msg.type) {
    case "choosePerspective": {
      if (!room || !ws.isSpectator) return;
      const sp = room.spectators.find(s => s.id === ws.playerId && s.ws === ws);
      if (!sp || sp.watchSeat != null) return;
      if (!Number.isInteger(msg.seat) || msg.seat < 0 || msg.seat > 3 || !room.seats[msg.seat]) return;
      sp.watchSeat = msg.seat;
      broadcast(room);
      break;
    }
    case "create": {
      const code = makeCode();
      const r = newRoom(code);
      rooms.set(code, r);
      joinRoom(ws, r, msg.name || "Player", msg.playerId);
      break;
    }
    case "createBots": {
      const code = makeCode();
      const r = newRoom(code);
      rooms.set(code, r);
      joinRoom(ws, r, msg.name || "Player", msg.playerId);
      fillBots(r);
      if (seatedCount(r) === 4) startHand(r);
      else broadcast(r);
      break;
    }
    case "join": {
      const r = rooms.get((msg.code || "").toUpperCase());
      if (!r) return send(ws, { type: "error", message: "No room with that code." });
      joinRoom(ws, r, msg.name || "Player", msg.playerId);
      break;
    }
    case "spectate": {
      const r = rooms.get((msg.code || "").toUpperCase());
      if (!r) return send(ws, { type: "error", message: "No room with that code." });
      joinSpectator(ws, r, msg.name || "Spectator", msg.playerId);
      break;
    }
    case "rejoin": {
      const r = rooms.get((msg.code || "").toUpperCase());
      if (!r) return send(ws, { type: "error", message: "Room no longer exists." });
      const seat = r.seats.findIndex((s) => s && s.id === msg.playerId);
      if (seat !== -1) {
        const wasDown = !r.seats[seat].connected;
        r.seats[seat].ws = ws; r.seats[seat].connected = true;
        ws.roomCode = r.code; ws.seat = seat; ws.playerId = msg.playerId; ws.isSpectator = false;
        ws.isAlive = true;
        if (wasDown) r.message = `${r.seats[seat].name} rejoined.`;
        broadcast(r);
        break;
      }
      const sp = r.spectators.find((s) => s && s.id === msg.playerId);
      if (!sp) return send(ws, { type: "error", message: "Could not find your seat." });
      sp.ws = ws; sp.connected = true;
      ws.roomCode = r.code; ws.seat = null; ws.playerId = msg.playerId; ws.isSpectator = true;
      ws.isAlive = true;
      broadcast(r);
      break;
    }
    case "addBot": {
      if (!room || room.phase !== "lobby") return;
      if (!addBotToRoom(room)) return send(ws, { type: "error", message: "No empty seat for a bot." });
      broadcast(room);
      break;
    }
    case "fillBots": {
      if (!room || room.phase !== "lobby") return;
      const added = fillBots(room);
      if (!added) return send(ws, { type: "error", message: "No empty seats for bots." });
      broadcast(room);
      break;
    }
    case "start": {
      if (!room || room.phase !== "lobby") return;
      if (seatedCount(room) !== 4) return send(ws, { type: "error", message: "Need all 4 seats filled." });
      room.dealer = 0;
      startHand(room);
      break;
    }
    case "bid": {
      if (!room || room.phase !== "bidding" || room.bidTurn !== ws.seat || room.bids[ws.seat] != null) return;
      const amount = msg.amount; // number or "pass"
      const floor = room.highBid ? room.highBid.amount + 1 : MIN_BID;
      if (amount !== "pass" && (typeof amount !== "number" || amount < floor || amount > 13)) {
        return send(ws, { type: "error", message: floor > 13 ? "No higher bid is possible. You can only pass." : `Bid must be ${floor}–13 or pass.` });
      }

      room.bids[ws.seat] = amount;
      room.bidCount += 1;
      if (amount !== "pass") room.highBid = { seat: ws.seat, amount };
      room.message = amount === "pass" ? `${room.seats[ws.seat].name} passes.` : `${room.seats[ws.seat].name} bids ${amount}.`;

      // One round only: once all 4 seats have acted, bidding is finished.
      if (room.bidCount >= 4) {
        if (room.highBid) finishBidding(room, room.highBid.seat, room.highBid.amount);
        else finishBidding(room, room.firstBidder, MIN_BID); // nobody bid -> first bidder forced to min
        return;
      }

      room.bidTurn = (room.bidTurn + 1) % 4;
      broadcast(room);
      break;
    }
    case "requestTrumpHighlight": {
      // Any seated player on either team may privately highlight cards matching
      // the selected trump suit. The reply is sent only to this socket and is
      // never stored in shared state or broadcast to the other devices.
      if (!room || (ws.isSpectator ? !room.spectators.some(s => s.id === ws.playerId && s.ws === ws && s.watchSeat != null) : ws.seat == null)) return;
      if (!room.trump || room.trumpHolder == null || room.phase === "lobby" || room.phase === "bidding" || room.phase === "pickTrump") {
        return send(ws, { type: "trumpHighlight", suit: null, message: "Trump has not been selected yet." });
      }
      return send(ws, { type: "trumpHighlight", suit: room.trump });
    }
    case "pickTrump": {
      if (!room || room.phase !== "pickTrump" || room.trumpHolder !== ws.seat) return;
      applyTrumpPick(room, msg.cardId);
      break;
    }
    case "play": {
      if (!room || room.phase !== "playing" || room.turn !== ws.seat || room.trick.length >= 4) return;
      const legalIds = legalMoveIds(room, ws.seat);
      if (!legalIds.includes(msg.cardId)) return send(ws, { type: "error", message: "That card is not playable now." });

      const hand = room.hands[ws.seat];
      const card = hand.find((c) => c.id === msg.cardId);
      if (!card) return;
      const lead = room.trick.length ? room.trick[0].card.suit : null;
      const hasLead = lead ? hand.some((c) => c.suit === lead) : true;
      const isDefender = room.trumpHolder != null && TEAM_OF(ws.seat) !== TEAM_OF(room.trumpHolder);
      const isTrumpHolder = room.trumpHolder != null && ws.seat === room.trumpHolder;
      let faceDown = false;

      // Public partnership inference for bots: a lead is a signal, and failing
      // to follow publicly proves that this seat is void in the led suit.
      if (!lead) room.botLastLeadSuit[ws.seat] = card.suit;
      if (lead && !hasLead && !room.botVoidSuits[ws.seat].includes(lead)) {
        room.botVoidSuits[ws.seat].push(lead);
      }

      // Only the player who set the trump may play face down when void before reveal.
      // Their partner must play face up.
      if (lead && !hasLead && !room.trumpActive && isTrumpHolder) {
        faceDown = true;
      }

      // Defender void in lead suit before reveal: reveal exact hidden trump card and force cut if possible.
      if (lead && !hasLead && !room.trumpActive && isDefender) {
        const myTrumps = hand.filter((c) => c.suit === room.trump);
        if (myTrumps.length && card.suit !== room.trump) {
          revealTrump(room, ws.seat, true);
          broadcast(room);
          return send(ws, { type: "error", message: "Trump revealed — you must play a trump card." });
        }
        revealTrump(room, ws.seat, false);
      }

      // Back-to-back Ace rule: an Ace counts as 0 only if this same player
      // won the immediately previous trick with an Ace. Merely playing an Ace
      // and losing the trick does not trigger the penalty.
      const zeroAce = card.rank === "A" && room.aceWonLastTrick[ws.seat];

      // apply the play
      if (faceDown) room.botPrivateDiscards[ws.seat].push({trick:room.botTrickHistory.length,card});
      room.hands[ws.seat] = hand.filter((c) => c.id !== card.id);
      room.trick.push({ seat: ws.seat, card, faceDown, zeroAce });
      room.lastTrick = null;
      if (faceDown) room.message = `${room.seats[ws.seat].name} played a card face down.`;
      else if (zeroAce) room.message = `${room.seats[ws.seat].name} played a back-to-back Ace — this Ace counts as 0.`;

      if (room.trick.length === 4) { broadcast(room); resolveTrick(room); }
      else { room.turn = (room.turn + 1) % 4; broadcast(room); }
      break;
    }
    case "skip": {
      // A losing player completes their TKMKBSDA gate; broadcast progress to everyone.
      if (!room || room.phase !== "handover" || room.loserTeam == null || ws.seat == null) return;
      if (TEAM_OF(ws.seat) !== room.loserTeam) return;
      if (room.skipsDone[ws.seat]) return;
      room.skipsDone[ws.seat] = true;
      broadcast(room);
      break;
    }
    case "nextHand": {
      if (!room || room.phase !== "handover" || room.khoti) return;
      // Both losing players must complete TKMKBSDA before a new hand can start.
      if (room.loserTeam != null) {
        const loserSeats = [0, 1, 2, 3].filter((s) => TEAM_OF(s) === room.loserTeam);
        const allSkipped = loserSeats.every((s) => room.skipsDone[s]);
        if (!allSkipped) return send(ws, { type: "error", message: "The losing team must finish their TKMKBSDA first." });
      }
      room.dealer = (room.dealer + 1) % 4;
      startHand(room);
      break;
    }
    case "newMatch": {
      if (!room) return;
      resetToLobby(room);
      break;
    }
  }
}

server.listen(PORT, () => console.log(`Band Rang server on http://localhost:${PORT}`));
