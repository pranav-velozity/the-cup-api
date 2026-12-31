// ============================================================
//  Round math — pure, local. A round's totals come from its own
//  snapshot; a season match compares two posted rounds from any
//  two courses through Stableford (the cross-course currency)
//  with hole-by-hole net-vs-par as the match-play detail.
// ============================================================

import { courseHandicap, allocateStrokes, stablefordPoints } from "./handicap.js";

// holes: [18] of gross (or null). Returns the totals to store on the round.
export function computeRoundTotals({ scorecard, handicapIndex, holes }) {
  const h = Array.isArray(holes) ? holes : [];
  const played = h.filter((g) => Number.isFinite(Number(g)) && g !== null).length;
  const gross = h.reduce((a, g) => (Number.isFinite(Number(g)) && g !== null ? a + Number(g) : a), 0);
  const out = { holes_played: played, gross_total: played ? gross : null, vs_par: null, net_total: null, stableford: null };
  const sc = scorecard;
  if (!sc || !Array.isArray(sc.par) || !played) return out;

  const ch = handicapIndex == null ? 0
    : courseHandicap(handicapIndex, sc.slope, sc.rating, sc.totals?.par) ?? 0;
  const strokes = allocateStrokes(ch, sc.si);

  let vsPar = 0, net = 0, stb = 0;
  for (let i = 0; i < 18; i++) {
    const g = h[i];
    if (!Number.isFinite(Number(g)) || g === null) continue;
    const par = Number(sc.par[i]);
    const n = Number(g) - (strokes[i] || 0);
    vsPar += Number(g) - par;
    net += n;
    stb += stablefordPoints(n, par);
  }
  out.vs_par = vsPar;
  out.net_total = net;
  out.stableford = stb;
  return out;
}

// Per-hole net-vs-par arrays for match-play comparison across courses.
function netVsParByHole(round) {
  const sc = round.scorecard;
  const ch = round.handicap_index == null ? 0
    : courseHandicap(round.handicap_index, sc.slope, sc.rating, sc.totals?.par) ?? 0;
  const strokes = allocateStrokes(ch, sc.si);
  return (round.holes || []).map((g, i) => {
    if (!Number.isFinite(Number(g)) || g === null) return null;
    return Number(g) - (strokes[i] || 0) - Number(sc.par[i]);
  });
}

// Compare two posted rounds (both need scorecards). Stableford decides;
// hole-by-hole net-vs-par is the story underneath.
export function compareRounds(challenger, opponent) {
  const a = netVsParByHole(challenger), b = netVsParByHole(opponent);
  let holesC = 0, holesO = 0, holesT = 0;
  for (let i = 0; i < 18; i++) {
    if (a[i] == null || b[i] == null) continue;
    if (a[i] < b[i]) holesC++;
    else if (b[i] < a[i]) holesO++;
    else holesT++;
  }
  const sc = challenger.stableford ?? 0, so = opponent.stableford ?? 0;
  return {
    stablefordChallenger: sc,
    stablefordOpponent: so,
    holesWonChallenger: holesC,
    holesWonOpponent: holesO,
    holesTied: holesT,
    winner: sc > so ? "C" : so > sc ? "O" : "T",
  };
}
