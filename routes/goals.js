// ============================================================
//  Goals — small CRUD; the intelligence lives in cAddi (setup
//  conversation, debrief, coaching) and on Home (progress).
// ============================================================
import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import { query } from "../db/pool.js";

const router = Router();
router.use(requireAuth);

const METRICS = ["handicap", "three_putts", "doubles", "fairways", "penalties", "putts", "custom"];

router.get("/", async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT * FROM goals WHERE clerk_id = $1 AND archived_at IS NULL ORDER BY created_at`, [req.userId]);
    res.json(rows);
  } catch (e) { next(e); }
});

router.post("/", async (req, res, next) => {
  try {
    const { title, metric, target, direction, horizon } = req.body || {};
    if (!title || typeof title !== "string") return res.status(400).json({ error: "A goal needs words" });
    const m = METRICS.includes(metric) ? metric : "custom";
    const dir = ["under", "over", "reach"].includes(direction) ? direction : "under";
    const t = Number.isFinite(Number(target)) ? Number(target) : null;
    const { rows: existing } = await query(
      `SELECT count(*)::int AS n FROM goals WHERE clerk_id = $1 AND archived_at IS NULL`, [req.userId]);
    if (existing[0].n >= 7) return res.status(400).json({ error: "Seven live goals is plenty — archive one first" });
    const { rows } = await query(
      `INSERT INTO goals (clerk_id, title, metric, target, direction, horizon)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [req.userId, title.slice(0, 120), m, t, dir, horizon ? String(horizon).slice(0, 40) : null]);
    res.json(rows[0]);
  } catch (e) { next(e); }
});

router.delete("/:id", async (req, res, next) => {
  try {
    await query(`UPDATE goals SET archived_at = now() WHERE id = $1 AND clerk_id = $2`, [req.params.id, req.userId]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

export default router;
