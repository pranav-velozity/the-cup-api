// ============================================================
//  Course snapshots — GolfKit at setup time only.
//
//  buildScorecard() turns get_tee_scorecard + get_tee_rating into
//  the compact snapshot stored on tournament_days.scorecard:
//    { par:[18], yards:[18], si:[18], totals:{par,yards}, rating, slope, fetchedAt }
//
//  GolfKit terms allow a 24h cache (longer retention needs the app
//  registered for Requested Courses, terms §5.6 — tracked in
//  docs/DESIGN.md). freshScorecard() transparently refetches a stale
//  snapshot server-side, so the scoring path still never waits on
//  GolfKit unless the snapshot has actually expired.
// ============================================================

import { golfkit, golfkitConfigured } from "./golfkit.js";
import { query } from "../db/pool.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export async function buildScorecard(courseId, tee, gender) {
  const args = { courseId, tee };
  if (gender === "M" || gender === "F") args.gender = gender;
  const [cardRes, rateRes] = await Promise.all([
    golfkit("get_tee_scorecard", args),
    golfkit("get_tee_rating", args),
  ]);
  if (cardRes.error) throw Object.assign(new Error(cardRes.error.message || "GolfKit scorecard failed"), { status: 502 });
  const card = cardRes.data || cardRes;
  const holes = Array.isArray(card.holes) ? card.holes : [];
  if (holes.length !== 18)
    throw Object.assign(new Error(`Course has a ${holes.length}-hole scorecard; only 18-hole tees are supported for now`), { status: 422 });
  const byNum = new Array(18).fill(null);
  for (const h of holes) {
    const n = Number(h.number);
    if (n >= 1 && n <= 18) byNum[n - 1] = h;
  }
  if (byNum.some((h) => !h))
    throw Object.assign(new Error("Scorecard is missing holes"), { status: 502 });
  const rate = rateRes?.data || {};
  return {
    par: byNum.map((h) => Number(h.par)),
    yards: byNum.map((h) => Number(h.yards)),
    si: byNum.map((h) => Number(h.strokeIndex)),
    totals: { par: Number(card.totals?.par), yards: Number(card.totals?.yards) },
    rating: Number.isFinite(Number(rate.courseRating)) ? Number(rate.courseRating) : null,
    slope: Number.isFinite(Number(rate.slopeRating)) ? Number(rate.slopeRating) : null,
    fetchedAt: new Date().toISOString(),
  };
}

// Return a day's scorecard, refreshing the stored snapshot if it is older
// than 24h (GolfKit cache window) and the key is configured. On refresh
// failure the stale snapshot is still returned — scoring never blocks.
export async function freshScorecard(day) {
  const sc = day?.scorecard;
  if (!sc) return null;
  const age = Date.now() - new Date(sc.fetchedAt || 0).getTime();
  if (age < DAY_MS || !day.course_id || !day.tee_name || !golfkitConfigured()) return sc;
  try {
    const next = await buildScorecard(day.course_id, day.tee_name, day.tee_gender);
    await query(`UPDATE tournament_days SET scorecard = $2 WHERE id = $1`, [day.id, JSON.stringify(next)]);
    return next;
  } catch (e) {
    console.error("[courses] snapshot refresh failed:", e.message);
    return sc;
  }
}
