// ============================================================
//  On-course data: packs, wind, pins. All player-side.
//  The pack download is the ONLY heavy call of a round — after
//  it lands on the device, every number is local.
// ============================================================

import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import { query } from "../db/pool.js";
import { freshPack, freshWind, freshGreen } from "../lib/packs.js";

const router = Router();
router.use(requireAuth);

// The full course pack (~2MB). First caller of the day builds it (~20–40s,
// 37 GolfKit calls ≈ 7¢); everyone after is served from the shared cache.
router.get("/:courseId/pack", async (req, res, next) => {
  try {
    const tee = String(req.query.tee || "").trim();
    if (!tee) return res.status(400).json({ error: "tee is required" });
    const pack = await freshPack(req.params.courseId, tee, req.query.gender);
    res.json(pack);
  } catch (e) { next(e); }
});

// Live wind for the course, cached 30 min server-side.
router.get("/:courseId/wind", async (req, res, next) => {
  try {
    res.json(await freshWind(req.params.courseId));
  } catch (e) { next(e); }
});

// One green's lidar grid + slope summary (~10KB). First visitor of the day
// pays ~2c for the whole field; everyone after is cache.
router.get("/:courseId/green/:hole", async (req, res, next) => {
  try {
    res.json(await freshGreen(req.params.courseId, req.params.hole));
  } catch (e) { next(e); }
});

// Today's pins on a course — shared by everyone playing it today.
router.get("/:courseId/pins", async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT hole, pos, set_name, set_at FROM pins
        WHERE course_id=$1 AND day=current_date ORDER BY hole`,
      [req.params.courseId]);
    res.json({ pins: rows });
  } catch (e) { next(e); }
});

const POSITIONS = ["front-left","front-center","front-right","middle-left","middle-center","middle-right","back-left","back-center","back-right"];

// Mark a pin: { hole, pos, name? } — last marker wins for the day.
router.post("/:courseId/pins", async (req, res, next) => {
  try {
    const hole = parseInt(req.body?.hole, 10);
    const pos = String(req.body?.pos || "");
    if (!(hole >= 1 && hole <= 18)) return res.status(400).json({ error: "hole must be 1..18" });
    if (!POSITIONS.includes(pos)) return res.status(400).json({ error: "pos must be one of the 3×3 grid positions" });
    const { rows } = await query(
      `INSERT INTO pins (course_id, hole, pos, set_by, set_name)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (course_id, hole, day)
         DO UPDATE SET pos=EXCLUDED.pos, set_by=EXCLUDED.set_by, set_name=EXCLUDED.set_name, set_at=now()
       RETURNING hole, pos, set_name, set_at`,
      [req.params.courseId, hole, pos, req.userId, String(req.body?.name || "").trim() || null]);
    res.status(201).json(rows[0]);
  } catch (e) { next(e); }
});

export default router;
