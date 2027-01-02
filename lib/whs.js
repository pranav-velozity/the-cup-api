// ============================================================
//  WHS handicap math — pure and local, computed from the
//  player's own posted rounds. Identical arithmetic to the
//  World Handicap System; surfaced as the "cAddi handicap"
//  because only clubs/associations issue official indexes.
// ============================================================

import { courseHandicap, allocateStrokes } from "./handicap.js";

// Net double bogey: each hole's gross capped at par + 2 + strokes received.
// Without a handicap yet (first rounds), WHS's newcomer cap of par + 5 applies.
export function adjustedGross(round) {
  const sc = round.scorecard;
  if (!sc || !Array.isArray(sc.par)) return null;
  const hasIndex = round.handicap_index != null;
  const ch = hasIndex ? courseHandicap(round.handicap_index, sc.slope, sc.rating, sc.totals?.par) ?? 0 : 0;
  const strokes = hasIndex ? allocateStrokes(ch, sc.si) : new Array(18).fill(0);
  let ags = 0, holes = 0;
  for (let i = 0; i < 18; i++) {
    const g = round.holes?.[i];
    if (!Number.isFinite(Number(g)) || g === null) continue;
    const par = Number(sc.par[i]);
    const cap = hasIndex ? par + 2 + (strokes[i] || 0) : par + 5;
    ags += Math.min(Number(g), cap);
    holes++;
  }
  return holes ? { ags, holes } : null;
}

// Score differential = (113 / slope) × (adjusted gross − course rating).
export function scoreDifferential(round) {
  const sc = round.scorecard;
  if (!sc || !Number.isFinite(Number(sc.slope)) || !Number.isFinite(Number(sc.rating))) return null;
  const adj = adjustedGross(round);
  if (!adj || adj.holes < 14) return null; // WHS needs (close to) a full round; 14+ holes scales acceptably for our purposes
  // Scale a 14-17 hole card up to 18 by par for the unplayed holes.
  let ags = adj.ags;
  if (adj.holes < 18) {
    for (let i = 0; i < 18; i++) {
      const g = round.holes?.[i];
      if (!Number.isFinite(Number(g)) || g === null) ags += Number(sc.par[i]);
    }
  }
  return Math.round(((113 / Number(sc.slope)) * (ags - Number(sc.rating))) * 10) / 10;
}

// The WHS selection table: how many of the latest differentials count, and
// any adjustment. (3 rounds: lowest − 2 … 20 rounds: average of best 8.)
const TABLE = [
  [3, 1, -2], [4, 1, -1], [5, 1, 0], [6, 2, -1], [8, 2, 0],
  [11, 3, 0], [14, 4, 0], [16, 5, 0], [18, 6, 0], [19, 7, 0], [20, 8, 0],
];

// rounds: posted, newest first. Returns null or
// { index, provisional, roundsUsed, totalRounds, differentials }
export function whsIndex(rounds) {
  const diffs = [];
  for (const r of rounds) {
    const d = scoreDifferential(r);
    if (d != null) diffs.push(d);
    if (diffs.length === 20) break;
  }
  if (!diffs.length) return null;
  const n = diffs.length;
  const sorted = [...diffs].sort((a, b) => a - b);
  let index, provisional = false;
  if (n < 3) { index = sorted[0] - 2; provisional = true; }
  else {
    const row = TABLE.find(([max]) => n <= max) || TABLE[TABLE.length - 1];
    const best = sorted.slice(0, row[1]);
    index = best.reduce((a, b) => a + b, 0) / best.length + row[2];
  }
  index = Math.min(54, Math.round(index * 10) / 10);
  return { index, provisional, roundsUsed: n, differentials: diffs.slice(0, 20) };
}

// Coach stats — the ingredients cAddi's advice is grounded in.
export function roundStats(rounds) {
  const played = rounds.filter((r) => r.scorecard && Array.isArray(r.holes) && r.holes_played >= 9);
  if (!played.length) return null;
  const byPar = { 3: { n: 0, sum: 0 }, 4: { n: 0, sum: 0 }, 5: { n: 0, sum: 0 } };
  let doubles = 0, holesCounted = 0, frontSum = 0, frontN = 0, backSum = 0, backN = 0;
  let puttsSum = 0, puttsN = 0, threePutts = 0, girHits = 0, girN = 0;
  let fwHit = 0, fwLeft = 0, fwRight = 0, penSum = 0;
  // momentum: sequences, not totals — what happens AFTER something happens
  let bbOpp = 0, bbGood = 0, ddOpp = 0, ddHit = 0, dblAll = 0, seqHoles = 0;
  let biOpp = 0, biDrop = 0, last4Sum = 0, last4N = 0, restSum = 0, restN = 0;
  for (const r of played) {
    const sc = r.scorecard;
    // sequence pass for momentum
    for (let i = 0; i < 18; i++) {
      const g = r.holes[i];
      if (!Number.isFinite(Number(g)) || g === null) continue;
      const d = Number(g) - Number(sc.par[i]);
      seqHoles++;
      if (d >= 2) dblAll++;
      if (i >= 14) { last4Sum += d; last4N++; } else { restSum += d; restN++; }
      const gn = r.holes[i + 1];
      if (i < 17 && Number.isFinite(Number(gn)) && gn !== null) {
        const dn = Number(gn) - Number(sc.par[i + 1]);
        if (d >= 2) { bbOpp++; if (dn <= 1) bbGood++; ddOpp++; if (dn >= 2) ddHit++; }
        if (d <= -1) { biOpp++; if (dn >= 1) biDrop++; }
      }
    }
    for (let i = 0; i < 18; i++) {
      const g = r.holes[i];
      if (!Number.isFinite(Number(g)) || g === null) continue;
      const par = Number(sc.par[i]);
      const d = Number(g) - par;
      if (byPar[par]) { byPar[par].n++; byPar[par].sum += d; }
      if (d >= 2) doubles++;
      holesCounted++;
      if (i < 9) { frontSum += d; frontN++; } else { backSum += d; backN++; }
      const fw = Array.isArray(r.fairways) ? r.fairways[i] : null;
      if (fw === "hit") fwHit++;
      else if (fw === "left") fwLeft++;
      else if (fw === "right") fwRight++;
      const pe = Array.isArray(r.penalties) ? r.penalties[i] : null;
      if (Number.isFinite(Number(pe)) && pe !== null) penSum += Number(pe);
      const pu = Array.isArray(r.putts) ? r.putts[i] : null;
      if (Number.isFinite(Number(pu)) && pu !== null) {
        puttsSum += Number(pu); puttsN++;
        if (Number(pu) >= 3) threePutts++;
        girN++;
        if (Number(g) - Number(pu) <= par - 2) girHits++;  // on in regulation
      }
    }
  }
  const avg = (o) => (o.n ? Math.round((o.sum / o.n) * 100) / 100 : null);
  const best = [...played].sort((a, b) => (a.vs_par ?? 99) - (b.vs_par ?? 99))[0];
  return {
    rounds: played.length,
    avgGross: Math.round(played.reduce((a, r) => a + (r.gross_total || 0), 0) / played.length),
    avgVsPar: Math.round(played.reduce((a, r) => a + (r.vs_par || 0), 0) / played.length * 10) / 10,
    avgStableford: Math.round(played.reduce((a, r) => a + (r.stableford || 0), 0) / played.length),
    vsParByParType: { par3: avg(byPar[3]), par4: avg(byPar[4]), par5: avg(byPar[5]) },
    doublesPerRound: Math.round((doubles / played.length) * 10) / 10,
    frontVsPar: frontN ? Math.round((frontSum / frontN) * 9 * 10) / 10 : null,
    backVsPar: backN ? Math.round((backSum / backN) * 9 * 10) / 10 : null,
    bestRound: best ? { course: best.course_name, gross: best.gross_total, vsPar: best.vs_par } : null,
    last5VsPar: played.slice(0, 5).map((r) => r.vs_par),
    fairways: (fwHit + fwLeft + fwRight) ? {
      n: fwHit + fwLeft + fwRight,
      hitPercent: Math.round((fwHit / (fwHit + fwLeft + fwRight)) * 100),
      missLeft: fwLeft, missRight: fwRight,
    } : null,
    penaltiesPerRound: Math.round((penSum / played.length) * 10) / 10,
    momentum: seqHoles >= 18 ? {
      bounceBack: bbOpp ? { opportunities: bbOpp, rate: Math.round((bbGood / bbOpp) * 100) } : null,
      tilt: ddOpp && dblAll ? {
        opportunities: ddOpp,
        ratio: Math.round(((ddHit / ddOpp) / Math.max(0.02, dblAll / seqHoles)) * 10) / 10,
      } : null,
      birdieFollow: biOpp ? { opportunities: biOpp, dropRate: Math.round((biDrop / biOpp) * 100) } : null,
      finish: last4N >= 8 ? {
        last4PerHole: Math.round((last4Sum / last4N) * 100) / 100,
        restPerHole: Math.round((restSum / restN) * 100) / 100,
      } : null,
    } : null,
    putting: puttsN ? {
      avgPerHole: Math.round((puttsSum / puttsN) * 100) / 100,
      threePutts,
      girPercent: girN ? Math.round((girHits / girN) * 100) : null,
    } : null,
  };
}
