// Pattern decomposition (singles, pairs, triples, pair tractors, triple tractors),
// follow-suit legality, throw (甩牌) validation & penalty, trumping, and trick-winner resolution.
// Supports both 2-deck (4-player) and 3-deck (6-player) Sheng Ji.

import {
  cardPower,
  effectiveSuit,
  tractorRank,
} from "./cards.js";

/**
 * Group identical (suit, rank) cards in a same-effective-suit list into triples, pairs, and singles.
 * Returns { triples, pairs, singles } where each triple has 3 cards and each pair has 2 cards.
 */
export function extractGroups(cards, levelRank, trumpSuit) {
  const buckets = new Map();
  for (const c of cards) {
    const key = c.suit + "-" + c.rank;
    const list = buckets.get(key);
    if (list === undefined) buckets.set(key, [c]);
    else list.push(c);
  }
  const triples = [];
  const pairs = [];
  const singles = [];
  for (const list of buckets.values()) {
    let idx = 0;
    while (list.length - idx >= 3) {
      const sample = list[idx];
      triples.push({
        suit: sample.suit,
        rank: sample.rank,
        cards: [list[idx], list[idx + 1], list[idx + 2]],
        power: cardPower(sample, levelRank, trumpSuit),
        tRank: tractorRank(sample, levelRank, trumpSuit),
      });
      idx += 3;
    }
    while (list.length - idx >= 2) {
      const sample = list[idx];
      pairs.push({
        suit: sample.suit,
        rank: sample.rank,
        cards: [list[idx], list[idx + 1]],
        power: cardPower(sample, levelRank, trumpSuit),
        tRank: tractorRank(sample, levelRank, trumpSuit),
      });
      idx += 2;
    }
    if (list.length - idx === 1) {
      singles.push(list[idx]);
    }
  }
  triples.sort((a, b) => b.tRank - a.tRank || b.power - a.power);
  pairs.sort((a, b) => b.tRank - a.tRank || b.power - a.power);
  singles.sort((a, b) => cardPower(b, levelRank, trumpSuit) - cardPower(a, levelRank, trumpSuit));
  return { triples, pairs, singles };
}

/**
 * Group identical (suit, rank) cards into pairs and singles (a 3-of-a-kind contributes 1 pair + 1 single).
 * Kept for full backward compatibility with 2-deck code and pair-requirement checks.
 */
export function extractPairsAndSingles(cards, levelRank, trumpSuit) {
  const { triples, pairs, singles } = extractGroups(cards, levelRank, trumpSuit);
  const allPairs = [...pairs];
  const allSingles = [...singles];
  for (const t of triples) {
    allPairs.push({
      suit: t.suit,
      rank: t.rank,
      cards: [t.cards[0], t.cards[1]],
      power: t.power,
      tRank: t.tRank,
    });
    allSingles.push(t.cards[2]);
  }
  allPairs.sort((a, b) => b.tRank - a.tRank || b.power - a.power);
  allSingles.sort((a, b) => cardPower(b, levelRank, trumpSuit) - cardPower(a, levelRank, trumpSuit));
  return { pairs: allPairs, singles: allSingles };
}

function extractMaximalChains(groups, typeName, mult) {
  const byTRank = new Map();
  for (const g of groups) {
    if (!byTRank.has(g.tRank)) byTRank.set(g.tRank, []);
    byTRank.get(g.tRank).push(g);
  }
  const tractors = [];
  while (true) {
    const activeRanks = [...byTRank.entries()]
      .filter(([, arr]) => arr.length > 0)
      .map(([r]) => r)
      .sort((a, b) => a - b);

    let bestStart = -1;
    let bestLen = 0;
    let i = 0;
    while (i < activeRanks.length) {
      let j = i;
      while (j + 1 < activeRanks.length && activeRanks[j + 1] === activeRanks[j] + 1) {
        j++;
      }
      const len = j - i + 1;
      if (len >= 2 && (len > bestLen || (len === bestLen && activeRanks[j] > activeRanks[bestStart + bestLen - 1]))) {
        bestStart = i;
        bestLen = len;
      }
      i = j + 1;
    }
    if (bestLen < 2) break;

    const chosen = [];
    for (let k = bestStart; k < bestStart + bestLen; k++) {
      chosen.push(byTRank.get(activeRanks[k]).shift());
    }
    chosen.sort((a, b) => b.tRank - a.tRank);
    tractors.push({
      type: typeName,
      length: chosen.length,
      cardCount: chosen.length * mult,
      topPower: chosen[0].power,
      topTRank: chosen[0].tRank,
      [mult === 3 ? "triples" : "pairs"]: chosen,
      cards: chosen.flatMap((g) => g.cards),
    });
  }

  const remaining = [];
  for (const arr of byTRank.values()) {
    for (const g of arr) remaining.push(g);
  }
  remaining.sort((a, b) => b.power - a.power);
  return { tractors, remaining };
}

/**
 * Decompose same-suit cards into maximal triple tractors, standalone triples,
 * pair tractors, standalone pairs, and singles.
 */
export function decomposeSuitCards(cards, levelRank, trumpSuit) {
  const { triples, pairs, singles } = extractGroups(cards, levelRank, trumpSuit);

  const { tractors: tripleTractors, remaining: remTriples } = extractMaximalChains(
    triples,
    "triple_tractor",
    3
  );
  const { tractors: pairTractors, remaining: remPairs } = extractMaximalChains(
    pairs,
    "tractor",
    2
  );

  const components = [
    ...tripleTractors,
    ...remTriples.map((t) => ({
      type: "triple",
      length: 1,
      cardCount: 3,
      topPower: t.power,
      topTRank: t.tRank,
      cards: t.cards,
    })),
    ...pairTractors,
    ...remPairs.map((p) => ({
      type: "pair",
      length: 1,
      cardCount: 2,
      topPower: p.power,
      topTRank: p.tRank,
      cards: p.cards,
    })),
    ...singles.map((c) => ({
      type: "single",
      length: 1,
      cardCount: 1,
      topPower: cardPower(c, levelRank, trumpSuit),
      topTRank: tractorRank(c, levelRank, trumpSuit),
      cards: [c],
    })),
  ];

  const order = { triple_tractor: 0, triple: 1, tractor: 2, pair: 3, single: 4 };
  components.sort((a, b) => {
    if (order[a.type] !== order[b.type]) return order[a.type] - order[b.type];
    if (b.length !== a.length) return b.length - a.length;
    return b.topPower - a.topPower;
  });
  return components;
}

function pickChainsFromMap(byTRank, lengths, preferHigh = false) {
  const dfs = (idx, acc) => {
    if (idx === lengths.length) return acc;
    const len = lengths[idx];
    const ranks = [...byTRank.keys()].sort((a, b) => (preferHigh ? b - a : a - b));
    for (const r of ranks) {
      const startR = preferHigh ? r - len + 1 : r;
      let ok = true;
      for (let d = 0; d < len; d++) {
        const arr = byTRank.get(startR + d);
        if (!arr || arr.length === 0) {
          ok = false;
          break;
        }
      }
      if (ok) {
        const taken = [];
        for (let d = 0; d < len; d++) taken.push(byTRank.get(startR + d).shift());
        const res = dfs(idx + 1, [...acc, ...taken]);
        if (res) return res;
        for (let d = 0; d < len; d++) byTRank.get(startR + d).unshift(taken[d]);
      }
    }
    return null;
  };
  return dfs(0, []);
}

/**
 * Check if a set of same-suit cards can cover required pair tractors & pairs (2-deck compatible signature).
 */
export function canCoverStructure(cards, requiredTractorLengths, requiredTotalPairs, levelRank, trumpSuit) {
  return canCoverFullStructure(
    cards,
    {
      requiredTripleTractors: [],
      requiredTriples: 0,
      requiredTractors: requiredTractorLengths || [],
      requiredPairs: requiredTotalPairs || 0,
    },
    levelRank,
    trumpSuit
  );
}

/**
 * Full 2-deck + 3-deck structure coverage check:
 * 1) Pick disjoint triple tractors of required lengths
 * 2) Pick remaining required standalone triples
 * 3) Any leftover triples split into 1 pair + 1 single, pooled with pairs to cover required pair tractors + pairs
 */
export function canCoverFullStructure(cards, req, levelRank, trumpSuit) {
  const reqTT = (req.requiredTripleTractors || []).slice().sort((a, b) => b - a);
  const reqTriples = req.requiredTriples || 0;
  const reqPT = (req.requiredTractors || []).slice().sort((a, b) => b - a);
  const reqPairs = req.requiredPairs || 0;

  const { triples, pairs } = extractGroups(cards, levelRank, trumpSuit);
  if (triples.length < reqTriples) return false;
  if (triples.length + pairs.length < reqTriples + reqPairs) return false;

  const tMap = new Map();
  for (const t of triples) {
    if (!tMap.has(t.tRank)) tMap.set(t.tRank, []);
    tMap.get(t.tRank).push(t);
  }
  const takenTT = pickChainsFromMap(tMap, reqTT, false);
  if (!takenTT) return false;

  const remTriples = [];
  for (const arr of tMap.values()) {
    for (const t of arr) remTriples.push(t);
  }
  const extraTriplesNeeded = Math.max(0, reqTriples - takenTT.length);
  if (remTriples.length < extraTriplesNeeded) return false;

  // Remaining triples beyond reqTriples can serve as pairs!
  const freeTriples = remTriples.slice(extraTriplesNeeded);
  const poolPairs = [
    ...pairs,
    ...freeTriples.map((t) => ({
      suit: t.suit,
      rank: t.rank,
      cards: [t.cards[0], t.cards[1]],
      power: t.power,
      tRank: t.tRank,
    })),
  ];
  if (poolPairs.length < reqPairs) return false;
  if (reqPT.length === 0) return true;

  const pMap = new Map();
  for (const p of poolPairs) {
    if (!pMap.has(p.tRank)) pMap.set(p.tRank, []);
    pMap.get(p.tRank).push(p);
  }
  return pickChainsFromMap(pMap, reqPT, false) !== null;
}

/**
 * Compute follow-suit structural requirements for a player holding handSuitCards.
 * Handles singles, pairs, triples, pair tractors, triple tractors, and degradation (triple -> pair when short).
 */
export function getFollowRequirements(handSuitCards, leadComponents, levelRank, trumpSuit) {
  const { triples, pairs } = extractGroups(handSuitCards, levelRank, trumpSuit);

  const leadTripleTractors = leadComponents
    .filter((c) => c.type === "triple_tractor")
    .map((c) => c.length)
    .sort((a, b) => b - a);
  const leadTotalTriples = leadComponents.reduce(
    (s, c) => s + (c.type === "triple_tractor" ? c.length : c.type === "triple" ? 1 : 0),
    0
  );
  const leadPairTractors = leadComponents
    .filter((c) => c.type === "tractor")
    .map((c) => c.length)
    .sort((a, b) => b - a);
  const leadBasePairs = leadComponents.reduce(
    (s, c) => s + (c.type === "tractor" ? c.length : c.type === "pair" ? 1 : 0),
    0
  );

  // 1. Triple tractors & triples
  const requiredTriples = Math.min(triples.length, leadTotalTriples);
  const requiredTripleTractors = [];
  const tMap = new Map();
  for (const t of triples) {
    if (!tMap.has(t.tRank)) tMap.set(t.tRank, []);
    tMap.get(t.tRank).push(t);
  }
  for (const len of leadTripleTractors) {
    const taken = pickChainsFromMap(tMap, [len], false);
    if (taken) requiredTripleTractors.push(len);
  }

  // Unfilled triples degrade into required pairs (standard 3-deck Sheng Ji rule)
  const unfilledTriples = leadTotalTriples - requiredTriples;
  const availPairsAfterTriples = pairs.length + Math.max(0, triples.length - requiredTriples);
  const requiredPairs = Math.min(availPairsAfterTriples, leadBasePairs + unfilledTriples);

  // 2. Pair tractors (using pairs + any leftover triples not consumed by requiredTriples)
  const requiredTractors = [];
  if (leadPairTractors.length > 0 && availPairsAfterTriples >= 2) {
    const remTriplesCount = Math.max(0, triples.length - requiredTriples);
    const usableTriples = [];
    for (const arr of tMap.values()) {
      for (const t of arr) usableTriples.push(t);
    }
    const extraTriplesUsed = Math.max(0, requiredTriples - requiredTripleTractors.reduce((a, b) => a + b, 0));
    const freeTriples = usableTriples.slice(extraTriplesUsed, extraTriplesUsed + remTriplesCount);
    const pMap = new Map();
    for (const p of [
      ...pairs,
      ...freeTriples.map((t) => ({
        suit: t.suit,
        rank: t.rank,
        cards: [t.cards[0], t.cards[1]],
        power: t.power,
        tRank: t.tRank,
      })),
    ]) {
      if (!pMap.has(p.tRank)) pMap.set(p.tRank, []);
      pMap.get(p.tRank).push(p);
    }
    for (const len of leadPairTractors) {
      const taken = pickChainsFromMap(pMap, [len], false);
      if (taken) requiredTractors.push(len);
    }
  }

  return {
    requiredTripleTractors,
    requiredTriples,
    requiredTractors,
    requiredPairs,
  };
}

export function validateLeadSelection(selected, hand, levelRank, trumpSuit) {
  if (!selected || selected.length === 0) {
    return { legal: false, reasonKey: "err_empty" };
  }
  const handIds = new Set(hand.map((c) => c.id));
  const seen = new Set();
  for (const c of selected) {
    if (!handIds.has(c.id) || seen.has(c.id)) {
      return { legal: false, reasonKey: "err_not_in_hand" };
    }
    seen.add(c.id);
  }
  const firstSuit = effectiveSuit(selected[0], levelRank, trumpSuit);
  for (let i = 1; i < selected.length; i++) {
    if (effectiveSuit(selected[i], levelRank, trumpSuit) !== firstSuit) {
      return { legal: false, reasonKey: "err_mixed_suit" };
    }
  }
  const components = decomposeSuitCards(selected, levelRank, trumpSuit);
  return {
    legal: true,
    ledSuit: firstSuit,
    components,
    isThrow: components.length > 1,
  };
}

function hasHigherChain(groups, length, minTopPower) {
  const rankSet = new Map();
  for (const g of groups) {
    if (!rankSet.has(g.tRank) || g.power > rankSet.get(g.tRank)) {
      rankSet.set(g.tRank, g.power);
    }
  }
  for (const [topR, topP] of rankSet.entries()) {
    if (topP <= minTopPower) continue;
    let ok = true;
    for (let d = 0; d < length; d++) {
      if (!rankSet.has(topR - d)) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

/**
 * Check if a throw (multi-component lead) is valid against all opponents' hands (4p or 6p).
 */
export function resolveThrow(selected, leaderSeat, allHands, levelRank, trumpSuit) {
  const ledSuit = effectiveSuit(selected[0], levelRank, trumpSuit);
  const components = decomposeSuitCards(selected, levelRank, trumpSuit);
  if (components.length <= 1) {
    return { valid: true, finalCards: selected, finalComponents: components, failed: false };
  }

  const numPlayers = allHands.length;
  const failedComponents = [];
  for (const comp of components) {
    let beaten = false;
    for (let seat = 0; seat < numPlayers; seat++) {
      if (seat % 2 === leaderSeat % 2) continue;
      const oppSuitCards = allHands[seat].filter(
        (c) => effectiveSuit(c, levelRank, trumpSuit) === ledSuit
      );
      if (oppSuitCards.length < comp.cardCount) continue;

      if (comp.type === "single") {
        if (oppSuitCards.some((c) => cardPower(c, levelRank, trumpSuit) > comp.topPower)) {
          beaten = true;
          break;
        }
      } else if (comp.type === "pair") {
        const { pairs } = extractPairsAndSingles(oppSuitCards, levelRank, trumpSuit);
        if (pairs.some((p) => p.power > comp.topPower)) {
          beaten = true;
          break;
        }
      } else if (comp.type === "tractor") {
        const { pairs } = extractPairsAndSingles(oppSuitCards, levelRank, trumpSuit);
        if (hasHigherChain(pairs, comp.length, comp.topPower)) {
          beaten = true;
          break;
        }
      } else if (comp.type === "triple") {
        const { triples } = extractGroups(oppSuitCards, levelRank, trumpSuit);
        if (triples.some((t) => t.power > comp.topPower)) {
          beaten = true;
          break;
        }
      } else if (comp.type === "triple_tractor") {
        const { triples } = extractGroups(oppSuitCards, levelRank, trumpSuit);
        if (hasHigherChain(triples, comp.length, comp.topPower)) {
          beaten = true;
          break;
        }
      }
    }
    if (beaten) failedComponents.push(comp);
  }

  if (failedComponents.length === 0) {
    return { valid: true, finalCards: selected, finalComponents: components, failed: false };
  }

  const typeWeight = { single: 0, pair: 1, tractor: 2, triple: 3, triple_tractor: 4 };
  failedComponents.sort((a, b) => {
    if (typeWeight[a.type] !== typeWeight[b.type]) return typeWeight[a.type] - typeWeight[b.type];
    if (a.length !== b.length) return a.length - b.length;
    return a.topPower - b.topPower;
  });
  const forced = failedComponents[0];
  return {
    valid: false,
    failed: true,
    forcedComponent: forced,
    finalCards: forced.cards,
    finalComponents: [forced],
  };
}

export function validateFollowSelection(selected, hand, leadCards, levelRank, trumpSuit) {
  const N = leadCards.length;
  if (!selected || selected.length !== N) {
    return {
      legal: false,
      reasonKey: "err_wrong_count",
      reasonParams: { expected: N, actual: selected ? selected.length : 0 },
    };
  }
  const handIds = new Set(hand.map((c) => c.id));
  const seen = new Set();
  for (const c of selected) {
    if (!handIds.has(c.id) || seen.has(c.id)) {
      return { legal: false, reasonKey: "err_not_in_hand" };
    }
    seen.add(c.id);
  }

  const ledSuit = effectiveSuit(leadCards[0], levelRank, trumpSuit);
  const handSuitCards = hand.filter((c) => effectiveSuit(c, levelRank, trumpSuit) === ledSuit);
  const selSuitCards = selected.filter((c) => effectiveSuit(c, levelRank, trumpSuit) === ledSuit);

  if (handSuitCards.length <= N) {
    if (selSuitCards.length !== handSuitCards.length) {
      return {
        legal: false,
        reasonKey: "err_must_play_all_suit",
        reasonParams: { suit: ledSuit, count: handSuitCards.length },
      };
    }
    return { legal: true };
  }

  if (selSuitCards.length !== N) {
    return { legal: false, reasonKey: "err_must_follow_suit", reasonParams: { suit: ledSuit } };
  }

  const leadComponents = decomposeSuitCards(leadCards, levelRank, trumpSuit);
  const req = getFollowRequirements(handSuitCards, leadComponents, levelRank, trumpSuit);

  if (!canCoverFullStructure(selected, req, levelRank, trumpSuit)) {
    if (req.requiredTripleTractors.length > 0 || req.requiredTractors.length > 0) {
      return {
        legal: false,
        reasonKey: "err_must_follow_tractor",
        reasonParams: { lengths: req.requiredTripleTractors.length ? req.requiredTripleTractors : req.requiredTractors },
      };
    }
    if (req.requiredTriples > 0) {
      return {
        legal: false,
        reasonKey: "err_must_follow_triple",
        reasonParams: { requiredTriples: req.requiredTriples },
      };
    }
    return {
      legal: false,
      reasonKey: "err_must_follow_pair",
      reasonParams: { requiredPairs: req.requiredPairs },
    };
  }

  return { legal: true };
}

function highestChainPower(groups, len) {
  const rankPower = new Map();
  for (const g of groups) {
    if (!rankPower.has(g.tRank) || g.power > rankPower.get(g.tRank)) {
      rankPower.set(g.tRank, g.power);
    }
  }
  let best = -1;
  for (const [topR, topP] of rankPower.entries()) {
    let ok = true;
    for (let d = 0; d < len; d++) {
      if (!rankPower.has(topR - d)) {
        ok = false;
        break;
      }
    }
    if (ok && topP > best) best = topP;
  }
  return best;
}

function structureComparisonPower(cards, leadComponents, levelRank, trumpSuit) {
  const req = {
    requiredTripleTractors: leadComponents
      .filter((c) => c.type === "triple_tractor")
      .map((c) => c.length)
      .sort((a, b) => b - a),
    requiredTriples: leadComponents.reduce(
      (s, c) => s + (c.type === "triple_tractor" ? c.length : c.type === "triple" ? 1 : 0),
      0
    ),
    requiredTractors: leadComponents
      .filter((c) => c.type === "tractor")
      .map((c) => c.length)
      .sort((a, b) => b - a),
    requiredPairs: leadComponents.reduce(
      (s, c) => s + (c.type === "tractor" ? c.length : c.type === "pair" ? 1 : 0),
      0
    ),
  };

  if (!canCoverFullStructure(cards, req, levelRank, trumpSuit)) {
    return -1;
  }

  if (req.requiredTripleTractors.length > 0) {
    const { triples } = extractGroups(cards, levelRank, trumpSuit);
    return highestChainPower(triples, req.requiredTripleTractors[0]);
  }
  if (req.requiredTriples > 0) {
    const { triples } = extractGroups(cards, levelRank, trumpSuit);
    return triples.length > 0 ? triples[0].power : -1;
  }
  if (req.requiredTractors.length > 0) {
    const { pairs } = extractPairsAndSingles(cards, levelRank, trumpSuit);
    return highestChainPower(pairs, req.requiredTractors[0]);
  }
  if (req.requiredPairs > 0) {
    const { pairs } = extractPairsAndSingles(cards, levelRank, trumpSuit);
    return pairs.length > 0 ? pairs[0].power : -1;
  }

  let best = -1;
  for (const c of cards) {
    const p = cardPower(c, levelRank, trumpSuit);
    if (p > best) best = p;
  }
  return best;
}

export function evaluateTrickWinner(plays, levelRank, trumpSuit) {
  if (!plays || plays.length === 0) return null;
  const lead = plays[0];
  const ledSuit = effectiveSuit(lead.cards[0], levelRank, trumpSuit);
  const leadComponents = decomposeSuitCards(lead.cards, levelRank, trumpSuit);
  const isThrowLead = leadComponents.length > 1;

  let winnerIdx = 0;
  let winnerIsTrump = ledSuit === "TRUMP";
  let winnerPower = structureComparisonPower(lead.cards, leadComponents, levelRank, trumpSuit);

  for (let i = 1; i < plays.length; i++) {
    const cards = plays[i].cards;
    const allLedSuit = cards.every((c) => effectiveSuit(c, levelRank, trumpSuit) === ledSuit);
    const allTrump = cards.every((c) => effectiveSuit(c, levelRank, trumpSuit) === "TRUMP");

    if (ledSuit !== "TRUMP" && allTrump) {
      const p = structureComparisonPower(cards, leadComponents, levelRank, trumpSuit);
      if (p >= 0) {
        if (!winnerIsTrump || p > winnerPower) {
          winnerIdx = i;
          winnerIsTrump = true;
          winnerPower = p;
        }
      }
    } else if (allLedSuit && !winnerIsTrump) {
      if (!isThrowLead) {
        const p = structureComparisonPower(cards, leadComponents, levelRank, trumpSuit);
        if (p > winnerPower) {
          winnerIdx = i;
          winnerPower = p;
        }
      }
    } else if (ledSuit === "TRUMP" && allTrump) {
      if (!isThrowLead) {
        const p = structureComparisonPower(cards, leadComponents, levelRank, trumpSuit);
        if (p > winnerPower) {
          winnerIdx = i;
          winnerPower = p;
        }
      }
    }
  }

  return {
    winnerSeat: plays[winnerIdx].seat,
    winningPlay: plays[winnerIdx],
    winningIndex: winnerIdx,
    trumped: ledSuit !== "TRUMP" && winnerIsTrump,
  };
}

/**
 * Kitty multiplier when defenders win the last trick:
 *  - Single: x2
 *  - Pair: x4
 *  - Triple: x8
 *  - Pair tractor of length k: x(2^(k+1)) (2-pair = x8, 3-pair = x16)
 *  - Triple tractor of length k: x(2^(k+2)) (2-triple = x16, 3-triple = x32)
 */
export function lastTrickKittyMultiplier(winningCards, levelRank, trumpSuit) {
  const comps = decomposeSuitCards(winningCards, levelRank, trumpSuit);
  let maxMult = 2;
  for (const c of comps) {
    if (c.type === "triple_tractor") {
      const m = Math.pow(2, c.length + 2);
      if (m > maxMult) maxMult = m;
    } else if (c.type === "triple") {
      if (8 > maxMult) maxMult = 8;
    } else if (c.type === "tractor") {
      const m = Math.pow(2, c.length + 1);
      if (m > maxMult) maxMult = m;
    } else if (c.type === "pair") {
      if (4 > maxMult) maxMult = 4;
    }
  }
  return maxMult;
}

/**
 * Generate a guaranteed-legal follow play from hand (handles 2-deck and 3-deck combos).
 */
export function buildLegalFollow(hand, leadCards, levelRank, trumpSuit, preferHigh = false) {
  const N = leadCards.length;
  const ledSuit = effectiveSuit(leadCards[0], levelRank, trumpSuit);
  const handSuitCards = hand.filter((c) => effectiveSuit(c, levelRank, trumpSuit) === ledSuit);

  if (handSuitCards.length <= N) {
    const chosen = [...handSuitCards];
    const others = hand
      .filter((c) => effectiveSuit(c, levelRank, trumpSuit) !== ledSuit)
      .sort((a, b) => {
        const pA = cardPower(a, levelRank, trumpSuit);
        const pB = cardPower(b, levelRank, trumpSuit);
        return preferHigh ? pB - pA : pA - pB;
      });
    while (chosen.length < N && others.length > 0) chosen.push(others.shift());
    return chosen;
  }

  const leadComponents = decomposeSuitCards(leadCards, levelRank, trumpSuit);
  const req = getFollowRequirements(handSuitCards, leadComponents, levelRank, trumpSuit);

  const chosen = [];
  const usedIds = new Set();

  const { triples, pairs } = extractGroups(handSuitCards, levelRank, trumpSuit);
  const tMap = new Map();
  for (const t of triples) {
    if (!tMap.has(t.tRank)) tMap.set(t.tRank, []);
    tMap.get(t.tRank).push(t);
  }

  // 1. Satisfy required triple tractors
  const takenTT = pickChainsFromMap(tMap, req.requiredTripleTractors, preferHigh) || [];
  for (const t of takenTT) {
    for (const c of t.cards) {
      chosen.push(c);
      usedIds.add(c.id);
    }
  }

  // 2. Satisfy remaining required triples
  let triplesSoFar = takenTT.length;
  const remTriples = [];
  for (const arr of tMap.values()) {
    for (const t of arr) remTriples.push(t);
  }
  remTriples.sort((a, b) => (preferHigh ? b.power - a.power : a.power - b.power));
  const freeTriples = [];
  for (const t of remTriples) {
    if (triplesSoFar < req.requiredTriples) {
      for (const c of t.cards) {
        chosen.push(c);
        usedIds.add(c.id);
      }
      triplesSoFar++;
    } else {
      freeTriples.push(t);
    }
  }

  // 3. Satisfy required pair tractors (using pairs + any leftover triples split into pairs)
  const poolPairs = [
    ...pairs,
    ...freeTriples.map((t) => ({
      suit: t.suit,
      rank: t.rank,
      cards: [t.cards[0], t.cards[1]],
      power: t.power,
      tRank: t.tRank,
    })),
  ];
  const pMap = new Map();
  for (const p of poolPairs) {
    if (!pMap.has(p.tRank)) pMap.set(p.tRank, []);
    pMap.get(p.tRank).push(p);
  }
  const takenPT = pickChainsFromMap(pMap, req.requiredTractors, preferHigh) || [];
  for (const p of takenPT) {
    for (const c of p.cards) {
      chosen.push(c);
      usedIds.add(c.id);
    }
  }

  // 4. Satisfy remaining required pairs
  let pairsSoFar = takenPT.length;
  const remPairs = [];
  for (const arr of pMap.values()) {
    for (const p of arr) remPairs.push(p);
  }
  remPairs.sort((a, b) => (preferHigh ? b.power - a.power : a.power - b.power));
  for (const p of remPairs) {
    if (pairsSoFar >= req.requiredPairs) break;
    for (const c of p.cards) {
      chosen.push(c);
      usedIds.add(c.id);
    }
    pairsSoFar++;
  }

  // 5. Fill remaining cards from unused handSuitCards
  const remSuit = handSuitCards
    .filter((c) => !usedIds.has(c.id))
    .sort((a, b) => {
      const pA = cardPower(a, levelRank, trumpSuit);
      const pB = cardPower(b, levelRank, trumpSuit);
      return preferHigh ? pB - pA : pA - pB;
    });
  for (const c of remSuit) {
    if (chosen.length >= N) break;
    chosen.push(c);
    usedIds.add(c.id);
  }

  return chosen;
}
