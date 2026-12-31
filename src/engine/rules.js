// Full Sheng Ji (升级) game rules: declaring (亮主/反主), kitty (扣底),
// trick execution, scoring, level progression, and serializable game state machine.
// Supports 4-player (2 decks, 108 cards) and 6-player (3 decks, 162 cards, 3v3 alternating seats).

import {
  LEVELS,
  REGULAR_SUITS,
  createDeck,
  shuffleDeck,
  totalPoints,
} from "./cards.js";
import {
  evaluateTrickWinner,
  lastTrickKittyMultiplier,
  resolveThrow,
  validateFollowSelection,
  validateLeadSelection,
} from "./patterns.js";

export function getModeConfig(numPlayers = 4) {
  if (numPlayers === 6) {
    return {
      numPlayers: 6,
      numDecks: 3,
      handSize: 26,
      dealTotal: 156,
      kittySize: 6,
      totalPoints: 300,
      bankThreshold: 120,
      levelStep: 60,
    };
  }
  return {
    numPlayers: 4,
    numDecks: 2,
    handSize: 25,
    dealTotal: 100,
    kittySize: 8,
    totalPoints: 200,
    bankThreshold: 80,
    levelStep: 40,
  };
}

/**
 * Declaration strengths:
 *  2-deck (4p): 1=single, 2=pair, 3=sj_pair (NT), 4=bj_pair (NT)
 *  3-deck (6p): 1=single, 2=pair, 3=triple, 4=sj_pair (NT), 5=bj_pair (NT), 6=sj_triple (NT), 7=bj_triple (NT)
 */
export function getAvailableDeclarations(hand, levelRank, currentDecl, seat, numDecks = 2) {
  const options = [];
  const curStrength = currentDecl ? currentDecl.strength : 0;
  const isThreeDeck = numDecks === 3;

  for (const suit of REGULAR_SUITS) {
    const levelCards = hand.filter((c) => c.suit === suit && c.rank === levelRank);
    if (levelCards.length >= 1 && curStrength < 1) {
      options.push({ seat, suit, strength: 1, cards: [levelCards[0]], kind: "single" });
    }
    if (levelCards.length >= 2 && curStrength < 2) {
      options.push({ seat, suit, strength: 2, cards: levelCards.slice(0, 2), kind: "pair" });
    }
    if (isThreeDeck && levelCards.length >= 3 && curStrength < 3) {
      options.push({ seat, suit, strength: 3, cards: levelCards.slice(0, 3), kind: "triple" });
    }
  }

  const sjs = hand.filter((c) => c.suit === "JOKER" && c.rank === "SJ");
  const bjs = hand.filter((c) => c.suit === "JOKER" && c.rank === "BJ");

  if (!isThreeDeck) {
    if (sjs.length >= 2 && curStrength < 3) {
      options.push({ seat, suit: "NT", strength: 3, cards: sjs.slice(0, 2), kind: "sj_pair" });
    }
    if (bjs.length >= 2 && curStrength < 4) {
      options.push({ seat, suit: "NT", strength: 4, cards: bjs.slice(0, 2), kind: "bj_pair" });
    }
  } else {
    if (sjs.length >= 2 && curStrength < 4) {
      options.push({ seat, suit: "NT", strength: 4, cards: sjs.slice(0, 2), kind: "sj_pair" });
    }
    if (bjs.length >= 2 && curStrength < 5) {
      options.push({ seat, suit: "NT", strength: 5, cards: bjs.slice(0, 2), kind: "bj_pair" });
    }
    if (sjs.length >= 3 && curStrength < 6) {
      options.push({ seat, suit: "NT", strength: 6, cards: sjs.slice(0, 3), kind: "sj_triple" });
    }
    if (bjs.length >= 3 && curStrength < 7) {
      options.push({ seat, suit: "NT", strength: 7, cards: bjs.slice(0, 3), kind: "bj_triple" });
    }
  }

  return options;
}

export function resolveNoDeclarationFallback(kitty, roundNumber, currentDealer) {
  let flippedCard = kitty[0];
  let trumpSuit = "S";
  for (const c of kitty) {
    if (c.suit !== "JOKER") {
      flippedCard = c;
      trumpSuit = c.suit;
      break;
    }
  }
  const dealer = currentDealer != null ? currentDealer : 0;
  return { trumpSuit, flippedCard, dealer };
}

/**
 * Compute end-of-hand scoring, kitty bonus, level changes, next dealer, and match victory.
 *  - 2-deck (4p): 200 pts, bankThreshold = 80, levelStep = 40
 *  - 3-deck (6p): 300 pts, bankThreshold = 120, levelStep = 60
 */
export function computeHandOutcome({
  teamLevels,
  dealer,
  defenderTrickPoints,
  kitty,
  lastTrickWinnerSeat,
  lastTrickWinningCards,
  levelRank,
  trumpSuit,
  numPlayers = 4,
  numDecks = 2,
}) {
  const cfg = getModeConfig(numPlayers === 6 || numDecks === 3 ? 6 : 4);
  const dealerTeam = dealer % 2;
  const defenderTeam = 1 - dealerTeam;

  const kittyRawPoints = totalPoints(kitty);
  const defendersWonLast = lastTrickWinnerSeat % 2 === defenderTeam;
  const kittyMultiplier = defendersWonLast
    ? lastTrickKittyMultiplier(lastTrickWinningCards, levelRank, trumpSuit)
    : 0;
  const kittyBonusPoints = defendersWonLast ? kittyRawPoints * kittyMultiplier : 0;
  const totalDefenderPoints = defenderTrickPoints + kittyBonusPoints;

  const newLevels = [...teamLevels];
  let dealerRetains = false;
  let levelsGained = 0;
  let winningTeam = dealerTeam;
  let nextDealer = dealer;
  let matchWinnerTeam = null;

  if (totalDefenderPoints < cfg.bankThreshold) {
    dealerRetains = true;
    winningTeam = dealerTeam;
    if (totalDefenderPoints === 0) levelsGained = 3;
    else if (totalDefenderPoints < cfg.levelStep) levelsGained = 2;
    else levelsGained = 1;

    if (teamLevels[dealerTeam] === 12) {
      matchWinnerTeam = dealerTeam;
      newLevels[dealerTeam] = 12;
    } else {
      newLevels[dealerTeam] = Math.min(12, teamLevels[dealerTeam] + levelsGained);
    }
    nextDealer = (dealer + 2) % cfg.numPlayers;
  } else {
    dealerRetains = false;
    winningTeam = defenderTeam;
    levelsGained = Math.floor((totalDefenderPoints - cfg.bankThreshold) / cfg.levelStep);
    newLevels[defenderTeam] = Math.min(12, teamLevels[defenderTeam] + levelsGained);
    nextDealer = (dealer + 1) % cfg.numPlayers;
  }

  return {
    dealerTeam,
    defenderTeam,
    defenderTrickPoints,
    kittyRawPoints,
    defendersWonLast,
    kittyMultiplier,
    kittyBonusPoints,
    totalDefenderPoints,
    bankThreshold: cfg.bankThreshold,
    dealerRetains,
    winningTeam,
    levelsGained,
    oldLevels: [...teamLevels],
    newLevels,
    nextDealer,
    matchWinnerTeam,
  };
}

export function createMatchState(options = {}) {
  const cfg = getModeConfig(options.numPlayers === 6 ? 6 : 4);
  return {
    version: 1,
    numPlayers: cfg.numPlayers,
    numDecks: cfg.numDecks,
    handSize: cfg.handSize,
    dealTotal: cfg.dealTotal,
    kittySize: cfg.kittySize,
    bankThreshold: cfg.bankThreshold,
    levelStep: cfg.levelStep,
    teamLevels: [0, 0],
    roundNumber: 0,
    dealer: null,
    matchWinnerTeam: null,
    phase: "idle",
    hand: null,
    history: [],
    settings: {
      difficulty: options.difficulty || "normal",
      perSeatDifficulty: options.perSeatDifficulty || null,
      dealSpeed: options.dealSpeed || "slow",
      allowThrows: options.allowThrows !== false,
      sound: options.sound !== false,
      preferencesVersion: 3,
    },
  };
}

export function startNewHand(matchState, rng = Math.random) {
  const cfg = getModeConfig(matchState.numPlayers || 4);
  const roundNumber = matchState.roundNumber + 1;
  const dealer = matchState.dealer;
  const levelIndex = dealer != null ? matchState.teamLevels[dealer % 2] : matchState.teamLevels[0];
  const levelRank = LEVELS[levelIndex];
  const deck = shuffleDeck(createDeck(cfg.numDecks), rng);
  const dealOrder = deck.slice(0, cfg.dealTotal);
  const kitty = deck.slice(cfg.dealTotal, cfg.dealTotal + cfg.kittySize);

  const handState = {
    roundNumber,
    levelIndex,
    levelRank,
    dealer,
    trumpSuit: null,
    declaration: null,
    fallbackFlip: null,
    dealDeck: dealOrder,
    dealStartSeat: dealer != null ? dealer : 0,
    dealIndex: 0,
    hands: Array.from({ length: cfg.numPlayers }, () => []),
    kitty,
    originalKitty: [...kitty],
    defenderPoints: 0,
    currentLeader: null,
    currentTurn: null,
    currentTrick: [],
    lastTrick: null,
    trickNumber: 0,
    playedTricks: [],
    outcome: null,
  };

  return {
    ...matchState,
    numPlayers: cfg.numPlayers,
    numDecks: cfg.numDecks,
    handSize: cfg.handSize,
    dealTotal: cfg.dealTotal,
    kittySize: cfg.kittySize,
    bankThreshold: cfg.bankThreshold,
    levelStep: cfg.levelStep,
    roundNumber,
    phase: "dealing",
    hand: handState,
  };
}

export function dealOneCard(matchState) {
  const h = matchState.hand;
  const cfg = getModeConfig(matchState.numPlayers || 4);
  if (!h || h.dealIndex >= cfg.dealTotal) return matchState;
  const seat = (h.dealStartSeat + h.dealIndex) % cfg.numPlayers;
  const card = h.dealDeck[h.dealIndex];
  h.hands[seat].push(card);
  h.dealIndex += 1;
  if (h.dealIndex >= cfg.dealTotal) {
    matchState.phase = "declare_wait";
  }
  return { seat, card, done: h.dealIndex >= cfg.dealTotal };
}

export function applyDeclaration(matchState, decl) {
  const h = matchState.hand;
  if (!h) return { ok: false, reason: "no_hand" };
  const numDecks = matchState.numDecks || (h.hands.length === 6 ? 3 : 2);
  const avail = getAvailableDeclarations(h.hands[decl.seat], h.levelRank, h.declaration, decl.seat, numDecks);
  const match = avail.find((o) => o.suit === decl.suit && o.strength === decl.strength);
  if (!match) return { ok: false, reason: "invalid_declaration" };

  const previous = h.declaration;
  match.overcall = !!previous && previous.seat !== match.seat;
  h.declarationHistory = [...(h.declarationHistory || (previous ? [previous] : [])), match];
  h.declaration = match;
  h.trumpSuit = match.suit;
  if (matchState.dealer == null) {
    h.dealer = match.seat;
  }
  return { ok: true, declaration: match };
}

export function finalizeDeclarationAndGiveKitty(matchState) {
  const h = matchState.hand;
  if (!h) return matchState;
  if (!h.declaration) {
    const fb = resolveNoDeclarationFallback(h.kitty, h.roundNumber, matchState.dealer);
    h.trumpSuit = fb.trumpSuit;
    h.dealer = fb.dealer;
    h.fallbackFlip = fb;
  } else if (h.dealer == null) {
    h.dealer = h.declaration.seat;
  }

  h.hands[h.dealer].push(...h.kitty);
  h.kitty = [];
  matchState.phase = "bury";
  return matchState;
}

export function applyKittyBurial(matchState, buriedCards) {
  const h = matchState.hand;
  const cfg = getModeConfig(matchState.numPlayers || 4);
  if (!h || matchState.phase !== "bury") return { ok: false, reason: "wrong_phase" };
  if (!buriedCards || buriedCards.length !== cfg.kittySize) {
    return { ok: false, reason: "must_bury_kitty", expected: cfg.kittySize };
  }
  const dealerHand = h.hands[h.dealer];
  const buryIds = new Set(buriedCards.map((c) => c.id));
  if (buryIds.size !== cfg.kittySize) return { ok: false, reason: "duplicate_cards" };
  for (const id of buryIds) {
    if (!dealerHand.some((c) => c.id === id)) return { ok: false, reason: "card_not_in_hand" };
  }

  h.hands[h.dealer] = dealerHand.filter((c) => !buryIds.has(c.id));
  h.kitty = [...buriedCards];
  h.currentLeader = h.dealer;
  h.currentTurn = h.dealer;
  h.trickNumber = 1;
  matchState.phase = "playing";
  return { ok: true };
}

export function executePlay(matchState, seat, selectedCards) {
  const h = matchState.hand;
  const cfg = getModeConfig(matchState.numPlayers || 4);
  if (!h || matchState.phase !== "playing") {
    return { ok: false, reasonKey: "err_wrong_phase" };
  }
  if (h.currentTurn !== seat) {
    return { ok: false, reasonKey: "err_not_your_turn" };
  }

  const playerHand = h.hands[seat];
  let finalCards = selectedCards;
  let throwResult = null;

  if (h.currentTrick.length === 0) {
    const v = validateLeadSelection(selectedCards, playerHand, h.levelRank, h.trumpSuit);
    if (!v.legal) return { ok: false, reasonKey: v.reasonKey, reasonParams: v.reasonParams };

    if (v.isThrow) {
      if (matchState.settings && matchState.settings.allowThrows === false) {
        return { ok: false, reasonKey: "err_throws_disabled" };
      }
      throwResult = resolveThrow(selectedCards, seat, h.hands, h.levelRank, h.trumpSuit);
      finalCards = throwResult.finalCards;
    }
  } else {
    const leadCards = h.currentTrick[0].cards;
    const v = validateFollowSelection(selectedCards, playerHand, leadCards, h.levelRank, h.trumpSuit);
    if (!v.legal) return { ok: false, reasonKey: v.reasonKey, reasonParams: v.reasonParams };
  }

  const playedIds = new Set(finalCards.map((c) => c.id));
  h.hands[seat] = playerHand.filter((c) => !playedIds.has(c.id));

  const playEntry = {
    seat,
    cards: finalCards,
    throwFailed: !!(throwResult && throwResult.failed),
    originalThrowCards: throwResult && throwResult.failed ? selectedCards : null,
  };
  h.currentTrick.push(playEntry);

  if (h.currentTrick.length < cfg.numPlayers) {
    h.currentTurn = (seat + 1) % cfg.numPlayers;
    return {
      ok: true,
      playEntry,
      trickComplete: false,
      handComplete: false,
      throwFailed: playEntry.throwFailed,
    };
  }

  const evalRes = evaluateTrickWinner(h.currentTrick, h.levelRank, h.trumpSuit);
  const trickCards = h.currentTrick.flatMap((p) => p.cards);
  const trickPoints = totalPoints(trickCards);
  const defenderTeam = 1 - (h.dealer % 2);
  if (evalRes.winnerSeat % 2 === defenderTeam) {
    h.defenderPoints += trickPoints;
  }

  const completedTrick = {
    trickNumber: h.trickNumber,
    plays: [...h.currentTrick],
    winnerSeat: evalRes.winnerSeat,
    winningCards: evalRes.winningPlay.cards,
    points: trickPoints,
    trumped: evalRes.trumped,
  };
  h.lastTrick = completedTrick;
  h.playedTricks.push(completedTrick);
  h.currentTrick = [];

  const handOver = h.hands.every((hand) => hand.length === 0);
  if (!handOver) {
    h.currentLeader = evalRes.winnerSeat;
    h.currentTurn = evalRes.winnerSeat;
    h.trickNumber += 1;
    return {
      ok: true,
      playEntry,
      trickComplete: true,
      completedTrick,
      handComplete: false,
      throwFailed: playEntry.throwFailed,
    };
  }

  const outcome = computeHandOutcome({
    teamLevels: matchState.teamLevels,
    dealer: h.dealer,
    defenderTrickPoints: h.defenderPoints,
    kitty: h.kitty,
    lastTrickWinnerSeat: completedTrick.winnerSeat,
    lastTrickWinningCards: completedTrick.winningCards,
    levelRank: h.levelRank,
    trumpSuit: h.trumpSuit,
    numPlayers: cfg.numPlayers,
    numDecks: cfg.numDecks,
  });

  h.outcome = outcome;
  matchState.teamLevels = outcome.newLevels;
  matchState.dealer = outcome.nextDealer;
  matchState.matchWinnerTeam = outcome.matchWinnerTeam;
  matchState.phase = outcome.matchWinnerTeam != null ? "match_over" : "hand_summary";
  matchState.history.push({
    roundNumber: h.roundNumber,
    levelRank: h.levelRank,
    trumpSuit: h.trumpSuit,
    dealer: h.dealer,
    totalDefenderPoints: outcome.totalDefenderPoints,
    dealerRetains: outcome.dealerRetains,
    levelsGained: outcome.levelsGained,
    newLevels: [...outcome.newLevels],
  });

  return {
    ok: true,
    playEntry,
    trickComplete: true,
    completedTrick,
    handComplete: true,
    outcome,
    throwFailed: playEntry.throwFailed,
  };
}
