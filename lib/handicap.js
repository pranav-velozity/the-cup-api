// ============================================================
//  Handicap math — pure, local, zero-API (the architecture law:
//  GolfKit supplies the scorecard once; every per-player number
//  is arithmetic we can do offline).
//
//  WHS: course handicap = round(index × slope/113 + (rating − par))
//  Allocation: floor(ch/18) strokes everywhere, plus one more on
//  the ch%18 hardest holes (strokeIndex 1..18). Plus handicaps
//  give strokes back starting from the EASIEST hole (SI 18).
// ============================================================

export function courseHandicap(index, slope, rating, par) {
  const i = Number(index);
  if (!Number.isFinite(i)) return null;
  const s = Number(slope) || 113;
  const r = Number(rating);
  const p = Number(par);
  const adj = Number.isFinite(r) && Number.isFinite(p) ? r - p : 0;
  return Math.round(i * (s / 113) + adj);
}

// si: 18-length array of stroke indexes (1 = hardest). Returns 18-length
// array of strokes received per hole (negative on plus handicaps).
export function allocateStrokes(ch, si) {
  const out = new Array(18).fill(0);
  const c = Number(ch);
  if (!Number.isFinite(c) || c === 0) return out;
  const order = Array.isArray(si) && si.length === 18 && si.every((x) => Number.isFinite(Number(x)))
    ? si.map(Number)
    : Array.from({ length: 18 }, (_, k) => k + 1); // fallback: hole number as SI
  if (c > 0) {
    const base = Math.floor(c / 18), extra = c % 18;
    for (let h = 0; h < 18; h++) out[h] = base + (order[h] <= extra ? 1 : 0);
  } else {
    const n = -c;
    const base = Math.floor(n / 18), extra = n % 18;
    for (let h = 0; h < 18; h++) out[h] = -(base + (order[h] > 18 - extra ? 1 : 0));
  }
  return out;
}

// Convenience: strokes a player receives on one hole (1-based).
export function strokesOnHole(index, scorecard, hole) {
  if (!scorecard) return 0;
  const ch = courseHandicap(index, scorecard.slope, scorecard.rating, scorecard.totals?.par);
  if (ch == null) return 0;
  return allocateStrokes(ch, scorecard.si)[hole - 1] || 0;
}

// Stableford points for one hole from net score vs par (standard table).
export function stablefordPoints(net, par) {
  const d = Number(net) - Number(par);
  if (!Number.isFinite(d)) return 0;
  if (d >= 2) return 0;
  return 2 - d; // bogey 1, par 2, birdie 3, eagle 4, albatross 5...
}
