import { Router } from "express";
import { query } from "../db/pool.js";
import { golfkit, golfkitConfigured } from "../lib/golfkit.js";

// Gated GolfKit proxy, used at setup/design time (course search, scorecards,
// hole maps) — never in the on-course scoring hot path. Access is gated by a
// gate pass: the admin mints one in the app and shares the 5-digit code with
// whoever (or whatever agent) needs course data. Revoking the pass revokes
// access; no new secrets are introduced.
//
// Only cheap read tools are proxied (everything here is $0.015/call or less);
// the expensive bundle tools (playable courses, bakes, swing uploads) are
// deliberately not reachable through this route.
const READ_TOOLS = new Set([
  "search_courses", "get_course", "get_course_profile", "get_course_contact",
  "list_tees", "get_tee", "get_tee_scorecard", "get_tee_rating", "get_hole_yardage",
  "list_holes", "get_hole", "get_green_shape", "get_fairway", "get_bunkers",
  "get_water", "get_tee_boxes", "get_hole_map", "get_course_map",
  "get_hole_elevation", "get_elevation_at_point", "get_green_3d", "get_green_slope",
  "get_putt_read", "get_green_distances", "get_hazard_distances",
  "get_distance_to_point", "get_layup", "get_plays_like", "locate_golfer",
  "get_wind", "get_hole_wind", "get_round_wind",
  "get_course_handicap", "get_strokes_on_hole", "score_hole", "recommend_tee",
  "get_balance", "get_usage", "balance", "usage",
]);

const router = Router();

// A valid, non-revoked gate pass in the x-gate-pass header unlocks the proxy.
async function requireGatePass(req, res, next) {
  try {
    const code = String(req.get("x-gate-pass") || "").trim();
    if (!/^\d{5}$/.test(code)) {
      return res.status(401).json({ error: "A 5-digit gate pass is required (x-gate-pass header)" });
    }
    const { rows } = await query(
      `SELECT status FROM gate_passes WHERE TRIM(code) = $1`,
      [code]
    );
    const pass = rows[0];
    if (!pass || pass.status === "revoked" || pass.status === "rejected") {
      return res.status(403).json({ error: "Gate pass not recognized" });
    }
    next();
  } catch (e) {
    next(e);
  }
}

router.use(requireGatePass);

// GET /api/golfkit/balance — prepaid balance, for the admin's peace of mind.
router.get("/balance", async (req, res, next) => {
  try {
    if (!golfkitConfigured()) return res.status(501).json({ error: "GolfKit isn't configured yet" });
    let out = await golfkit("get_balance");
    if (out.error) out = await golfkit("balance");
    res.status(out.error ? 502 : 200).json(out);
  } catch (e) {
    next(e);
  }
});

// GET /api/golfkit/openapi — pass through GolfKit's own schema, so tooling can
// read exact argument shapes without embedding them here.
router.get("/openapi", async (req, res, next) => {
  try {
    const r = await fetch("https://api.golfkit.dev/openapi.json");
    if (!r.ok) return res.status(502).json({ error: `GolfKit openapi returned ${r.status}` });
    res.json(await r.json());
  } catch (e) {
    next(e);
  }
});

// POST /api/golfkit/call { tool, args } — one allowlisted read tool per call.
router.post("/call", async (req, res, next) => {
  try {
    if (!golfkitConfigured()) return res.status(501).json({ error: "GolfKit isn't configured yet" });
    const { tool, args } = req.body || {};
    if (!READ_TOOLS.has(String(tool))) {
      return res.status(400).json({ error: "Unknown or non-proxied tool" });
    }
    const out = await golfkit(tool, args || {});
    res.status(out.error ? 502 : 200).json(out);
  } catch (e) {
    next(e);
  }
});

export default router;
