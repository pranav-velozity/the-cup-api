// ============================================================
//  Solo rounds — the atomic unit of year-round play.
//  GolfKit at setup time only: the scorecard snapshots onto the
//  round at creation; every hole entry is pure local math.
// ============================================================

import { Router } from "express";
import { requireAuth, attachClerkUser, primaryPhone } from "../middleware/auth.js";
import { query } from "../db/pool.js";
import { golfkit, golfkitConfigured } from "../lib/golfkit.js";
import { buildScorecard } from "../lib/courses.js";
import { computeRoundTotals } from "../lib/rounds.js";
import { whsIndex, roundStats } from "../lib/whs.js";
import { resolveSeasonSlots } from "./groups.js";

const router = Router();
router.use(requireAuth, attachClerkUser);

const displayName = (u) =>
  [u?.first_name, u?.last_name].filter(Boolean).join(" ").trim() ||
  u?.username || null;

// ---- course lookup (player-side; same proxied GolfKit reads) -------------

router.get("/courses/search", async (req, res, next) => {
  try {
    if (!golfkitConfigured()) return res.status(503).json({ error: "Course data isn't configured" });
    const q = String(req.query.q || "").trim();
    if (q.length < 3) return res.json({ courses: [] });
    const out = await golfkit("search_courses", { query: q });
    if (out.error) return res.status(502).json({ error: out.error.message || "Course search failed" });
    const list = out.data?.courses || out.data?.results || [];
    res.json({
      courses: list.slice(0, 10).map((c) => ({
        courseId: String(c.courseId ?? c.id),
        name: c.name,
        city: c.city || c.locality || null,
        region: c.region || c.state || null,
        country: c.country || null,
        holeGeometryAvailable: !!c.holeGeometryAvailable,
      })),
    });
  } catch (e) { next(e); }
});

router.get("/courses/:courseId/tees", async (req, res, next) => {
  try {
    if (!golfkitConfigured()) return res.status(503).json({ error: "Course data isn't configured" });
    const out = await golfkit("list_tees", { courseId: req.params.courseId });
    if (out.error) return res.status(502).json({ error: out.error.message || "Tee lookup failed" });
    res.json({ tees: out.data?.tees || out.data?.teeSets || [] });
  } catch (e) { next(e); }
});

// ---- rounds ---------------------------------------------------------------

// Start a round. Course optional: without one it's a gross-only card.
// { courseId, courseName, tee, gender, handicapIndex }
router.post("/", async (req, res, next) => {
  try {
    const f = req.body || {};
    let scorecard = null;
    if (f.courseId) {
      if (!golfkitConfigured()) return res.status(503).json({ error: "Course data isn't configured" });
      if (!f.tee) return res.status(400).json({ error: "tee is required with a course" });
      scorecard = await buildScorecard(String(f.courseId), String(f.tee), f.gender);
    }
    let hi = null;
    if (f.handicapIndex !== null && f.handicapIndex !== undefined && f.handicapIndex !== "") {
      hi = Number(String(f.handicapIndex).replace("+", "-"));
      if (!Number.isFinite(hi) || hi < -10 || hi > 54)
        return res.status(400).json({ error: "handicapIndex must be between +10 and 54" });
    }
    const { rows } = await query(
      `INSERT INTO rounds (player_clerk_id, player_name, course_id, course_name, tee_name, tee_gender, scorecard, handicap_index, holes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [req.userId, displayName(req.clerkUser), f.courseId ? String(f.courseId) : null,
       f.courseName || null, f.tee || null,
       f.gender === "F" ? "F" : f.gender === "M" ? "M" : null,
       scorecard ? JSON.stringify(scorecard) : null, hi,
       JSON.stringify(new Array(18).fill(null))]
    );
    res.status(201).json(rows[0]);
  } catch (e) { next(e); }
});

// The cAddi handicap: WHS math over my posted rounds.
router.get("/handicap", async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT * FROM rounds WHERE player_clerk_id=$1 AND posted_at IS NOT NULL
        ORDER BY posted_at DESC LIMIT 40`, [req.userId]);
    const result = whsIndex(rows);
    res.json(result || { index: null, provisional: true, roundsUsed: 0 });
  } catch (e) { next(e); }
});

// Coach stats — what cAddi's "get better" advice is grounded in.
router.get("/stats", async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT * FROM rounds WHERE player_clerk_id=$1 AND posted_at IS NOT NULL
        ORDER BY posted_at DESC LIMIT 40`, [req.userId]);
    res.json({ stats: roundStats(rows), handicap: whsIndex(rows) });
  } catch (e) { next(e); }
});

// My rounds, newest first.
router.get("/", async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT id, course_name, tee_name, holes_played, gross_total, vs_par, net_total, stableford,
              started_at, posted_at
         FROM rounds WHERE player_clerk_id = $1 ORDER BY started_at DESC LIMIT 50`,
      [req.userId]
    );
    res.json({ rounds: rows });
  } catch (e) { next(e); }
});

router.get("/:id", async (req, res, next) => {
  try {
    const { rows } = await query(`SELECT * FROM rounds WHERE id = $1`, [req.params.id]);
    const r = rows[0];
    if (!r) return res.status(404).json({ error: "Round not found" });
    if (r.player_clerk_id !== req.userId) {
      // Shared rounds are readable by members of a group it was posted to.
      const { rows: ok } = await query(
        `SELECT 1 FROM group_posts gp JOIN group_members gm ON gm.group_id = gp.group_id
          WHERE gp.round_id = $1 AND gm.clerk_id = $2 LIMIT 1`,
        [r.id, req.userId]
      );
      if (!ok.length) return res.status(403).json({ error: "Not your round" });
    }
    res.json(r);
  } catch (e) { next(e); }
});

// Enter / clear one hole's gross. LWW is unnecessary — single author.
router.put("/:id/holes/:hole", async (req, res, next) => {
  try {
    const hole = parseInt(req.params.hole, 10);
    if (!(hole >= 1 && hole <= 18)) return res.status(400).json({ error: "hole must be 1..18" });
    const { rows } = await query(`SELECT * FROM rounds WHERE id = $1`, [req.params.id]);
    const r = rows[0];
    if (!r) return res.status(404).json({ error: "Round not found" });
    if (r.player_clerk_id !== req.userId) return res.status(403).json({ error: "Not your round" });
    if (r.posted_at) return res.status(409).json({ error: "This round is already posted" });

    const g = req.body?.gross;
    const val = g == null ? null : Math.round(Number(g));
    if (val !== null && !(val >= 1 && val <= 20))
      return res.status(400).json({ error: "gross must be 1..20" });
    const p = req.body?.putts;
    const pVal = p === undefined ? undefined : p == null ? null : Math.round(Number(p));
    if (pVal !== undefined && pVal !== null && !(pVal >= 0 && pVal <= 10))
      return res.status(400).json({ error: "putts must be 0..10" });
    const pen = req.body?.penalties;
    const penVal = pen === undefined ? undefined : pen == null ? null : Math.round(Number(pen));
    if (penVal !== undefined && penVal !== null && !(penVal >= 0 && penVal <= 5))
      return res.status(400).json({ error: "penalties must be 0..5" });
    const fw = req.body?.fairway;
    const fwVal = fw === undefined ? undefined : fw == null ? null : String(fw);
    if (fwVal !== undefined && fwVal !== null && !["hit", "left", "right"].includes(fwVal))
      return res.status(400).json({ error: "fairway must be hit/left/right" });

    const holes = Array.isArray(r.holes) ? r.holes.slice() : new Array(18).fill(null);
    while (holes.length < 18) holes.push(null);
    holes[hole - 1] = val;
    const putts = Array.isArray(r.putts) ? r.putts.slice() : new Array(18).fill(null);
    while (putts.length < 18) putts.push(null);
    if (pVal !== undefined) putts[hole - 1] = pVal;
    const pens = Array.isArray(r.penalties) ? r.penalties.slice() : new Array(18).fill(null);
    while (pens.length < 18) pens.push(null);
    if (penVal !== undefined) pens[hole - 1] = penVal;
    const fws = Array.isArray(r.fairways) ? r.fairways.slice() : new Array(18).fill(null);
    while (fws.length < 18) fws.push(null);
    if (fwVal !== undefined) fws[hole - 1] = fwVal;
    if (val === null) { putts[hole - 1] = null; pens[hole - 1] = null; fws[hole - 1] = null; } // clearing the hole clears its stats
    const totals = computeRoundTotals({ scorecard: r.scorecard, handicapIndex: r.handicap_index, holes });

    const { rows: up } = await query(
      `UPDATE rounds SET holes=$2, putts=$3, penalties=$9, fairways=$10, holes_played=$4, gross_total=$5, vs_par=$6, net_total=$7, stableford=$8
        WHERE id=$1 RETURNING *`,
      [r.id, JSON.stringify(holes), JSON.stringify(putts), totals.holes_played, totals.gross_total,
       totals.vs_par, totals.net_total, totals.stableford, JSON.stringify(pens), JSON.stringify(fws)]
    );
    res.json(up[0]);
  } catch (e) { next(e); }
});

// Post (finish) the round, optionally sharing to groups:
// { groupIds: [...] } — each share lands on the group board and fills any
// open season match of mine in that group that is waiting for my round.
router.post("/:id/post", async (req, res, next) => {
  try {
    const { rows } = await query(`SELECT * FROM rounds WHERE id = $1`, [req.params.id]);
    const r = rows[0];
    if (!r) return res.status(404).json({ error: "Round not found" });
    if (r.player_clerk_id !== req.userId) return res.status(403).json({ error: "Not your round" });
    if (!r.holes_played) return res.status(400).json({ error: "Enter at least one hole first" });

    const posted = r.posted_at ? r
      : (await query(`UPDATE rounds SET posted_at = now() WHERE id=$1 RETURNING *`, [r.id])).rows[0];

    const phone = primaryPhone(req.clerkUser);
    const groupIds = Array.isArray(req.body?.groupIds) ? req.body.groupIds : [];
    const shared = [], seasonResults = [];
    for (const gid of groupIds) {
      const { rows: me } = await query(
        `SELECT * FROM group_members WHERE group_id=$1 AND (clerk_id=$2 OR phone_key = $3) LIMIT 1`,
        [gid, req.userId, phoneKeySafe(phone)]
      );
      if (!me.length) continue; // not a member — skip silently
      const member = me[0];
      if (!member.clerk_id)
        await query(`UPDATE group_members SET clerk_id=$2 WHERE id=$1`, [member.id, req.userId]);
      await query(
        `INSERT INTO group_posts (group_id, kind, author_clerk_id, author_name, round_id)
         VALUES ($1,'round',$2,$3,$4)`,
        [gid, req.userId, member.name || posted.player_name, posted.id]
      );
      shared.push(gid);
      const resolved = await resolveSeasonSlots(gid, member.id, posted);
      seasonResults.push(...resolved);
    }
    res.json({ round: posted, sharedTo: shared, seasonResults });
  } catch (e) { next(e); }
});

// Measured / honor moment on a solo round:
// { kind, hole, value?, unit?, geo? } — long_drive & closest_pin carry evidence.
const ROUND_MOMENT_KINDS = ["long_drive", "closest_pin", "chip_in", "sandy", "snake"];
router.post("/:id/moments", async (req, res, next) => {
  try {
    const { rows } = await query(`SELECT * FROM rounds WHERE id = $1`, [req.params.id]);
    const r = rows[0];
    if (!r) return res.status(404).json({ error: "Round not found" });
    if (r.player_clerk_id !== req.userId) return res.status(403).json({ error: "Not your round" });
    const kind = String(req.body?.kind || "");
    if (!ROUND_MOMENT_KINDS.includes(kind)) return res.status(400).json({ error: "Unsupported moment kind" });
    const hole = parseInt(req.body?.hole, 10);
    if (!(hole >= 1 && hole <= 18)) return res.status(400).json({ error: "hole must be 1..18" });
    const measured = kind === "long_drive" || kind === "closest_pin";
    const value = req.body?.value == null ? null : Number(req.body.value);
    if (measured && !Number.isFinite(value)) return res.status(400).json({ error: "value required for measured moments" });
    const { rows: mo } = await query(
      `INSERT INTO moments (round_id, player_name, hole, kind, source, value, unit, geo, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [r.id, r.player_name, hole, kind, measured ? "measured" : "honor",
       value, req.body?.unit ? String(req.body.unit).slice(0, 12) : (measured ? "yds" : null),
       req.body?.geo ? JSON.stringify(req.body.geo) : null, req.userId]);
    res.status(201).json(mo[0]);
  } catch (e) { next(e); }
});

router.delete("/:id", async (req, res, next) => {
  try {
    const { rowCount } = await query(
      `DELETE FROM rounds WHERE id=$1 AND player_clerk_id=$2 AND posted_at IS NULL`,
      [req.params.id, req.userId]
    );
    if (!rowCount) return res.status(404).json({ error: "Round not found, or already posted" });
    res.status(204).end();
  } catch (e) { next(e); }
});

// Local import to avoid a cycle with lib/phone (groups.js re-exports helpers).
import { phoneKey } from "../lib/phone.js";
function phoneKeySafe(p) { try { return phoneKey(p) || ""; } catch { return ""; } }

export default router;
