import { Router } from "express";
import { requireAuth, attachClerkUser } from "../middleware/auth.js";
import { query, withTransaction } from "../db/pool.js";
import { uniqueCode } from "../lib/codes.js";
import { toE164, cleanLoose } from "../lib/phone.js";
import { notifyAdmins } from "../lib/notify.js";
import { isFreeForAll } from "../lib/settings.js";
import { normalizeDay, sideSize, matchKind } from "../lib/formats.js";
import { golfkit, golfkitConfigured } from "../lib/golfkit.js";
import { buildScorecard } from "../lib/courses.js";

const router = Router();
router.use(requireAuth, attachClerkUser);

// Assert the signed-in user owns this tournament; returns the row.
async function ownedTournament(id, userId) {
  const { rows } = await query(`SELECT * FROM tournaments WHERE id = $1`, [id]);
  const t = rows[0];
  if (!t) throw Object.assign(new Error("Tournament not found"), { status: 404 });
  if (t.organizer_clerk_id !== userId)
    throw Object.assign(new Error("Not your tournament"), { status: 403 });
  return t;
}

// Redeem a gate pass -> create a tournament + blank matches in one transaction.
router.post("/redeem", async (req, res, next) => {
  const { code, name, teamA, teamB, days } = req.body || {};
  if (!code || !name)
    return res.status(400).json({ error: "code and name are required" });

  // Normalize the day config (1..4 days). Fall back to the classic 2-day mix.
  const DEFAULT_DAYS = [
    { scoring: "match", format: "singles", count: 18, pph: 1, playAll: true },
    { scoring: "match", format: "scramble", count: 9, pph: 2, playAll: true },
  ];
  const clampInt = (v, def, lo, hi) =>
    Math.min(Math.max(parseInt(v ?? def, 10) || def, lo), hi);
  const cfg = (Array.isArray(days) && days.length ? days : DEFAULT_DAYS)
    .slice(0, 4)
    .map((d) => {
      const { scoring, format } = normalizeDay(d);
      const isScramble = sideSize(format) > 1;
      return {
        scoring,
        format,
        count: clampInt(d.count, isScramble ? 9 : 18, 1, 30),
        pph: scoring === "match" ? clampInt(d.pph, isScramble ? 2 : 1, 1, 10) : 1, // stroke ignores pph
        playAll: d.playAll !== false,
      };
    });

  try {
    const tournament = await withTransaction(async (c) => {
      // Lock the pass row to prevent two organizers racing on the same code.
      const { rows: passes } = await c.query(
        `SELECT * FROM gate_passes WHERE code = $1 FOR UPDATE`,
        [String(code).trim()]
      );
      const pass = passes[0];
      if (!pass)
        throw Object.assign(new Error("Invalid gate pass"), { status: 404 });
      if (pass.status !== "unused")
        throw Object.assign(new Error("This gate pass has already been used"), {
          status: 409,
        });
      if (pass.expires_at && new Date(pass.expires_at) < new Date())
        throw Object.assign(new Error("This gate pass has expired"), {
          status: 409,
        });

      const tcode = await uniqueCode("tournaments");

      const { rows: tRows } = await c.query(
        `INSERT INTO tournaments
           (code, name, organizer_clerk_id, gate_pass_id,
            team_a_name, team_a_color, team_a_emoji, team_a_kind, team_a_logo_url,
            team_b_name, team_b_color, team_b_emoji, team_b_kind, team_b_logo_url)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         RETURNING *`,
        [
          tcode,
          name,
          req.userId,
          pass.id,
          teamA?.name || "Team A",
          teamA?.color || "#2E7D5B",
          teamA?.emoji || null,
          teamA?.kind || "crest",
          teamA?.logoUrl || null,
          teamB?.name || "Team B",
          teamB?.color || "#B68A2E",
          teamB?.emoji || null,
          teamB?.kind || "crest",
          teamB?.logoUrl || null,
        ]
      );
      const t = tRows[0];

      await c.query(
        `UPDATE gate_passes
         SET status='claimed', claimed_by_clerk_id=$1, tournament_id=$2, claimed_at=now()
         WHERE id=$3`,
        [req.userId, t.id, pass.id]
      );

      // Create each day + its blank matches so scoring has rows to write into.
      for (let di = 0; di < cfg.length; di++) {
        const d = cfg[di];
        await c.query(
          `INSERT INTO tournament_days
             (tournament_id, day_index, scoring, format, points_per_hole, play_all)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [t.id, di, d.scoring, d.format, d.pph, d.playAll]
        );
        const values = [];
        const params = [];
        let i = 1;
        // matches.kind only encodes side size; the day's scoring axis decides math.
        const kind = matchKind(d.format);
        for (let n = 1; n <= d.count; n++) {
          values.push(`($${i++},$${i++},$${i++},$${i++},$${i++})`);
          params.push(t.id, di, kind, `Match ${n}`, n);
        }
        await c.query(
          `INSERT INTO matches (tournament_id, day_index, kind, label, ordinal)
           VALUES ${values.join(",")}`,
          params
        );
      }

      return t;
    });

    res.status(201).json(tournament);
  } catch (e) {
    next(e);
  }
});

// List tournaments I organize.
router.get("/tournaments", async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT * FROM tournaments WHERE organizer_clerk_id = $1 ORDER BY created_at DESC`,
      [req.userId]
    );
    res.json(rows);
  } catch (e) {
    next(e);
  }
});

// Full tournament detail (roster + matches + who has registered).
router.get("/tournaments/:id", async (req, res, next) => {
  try {
    const t = await ownedTournament(req.params.id, req.userId);
    const [{ rows: days }, { rows: roster }, { rows: matches }, { rows: registrations }, { rows: scored }] =
      await Promise.all([
        query(
          `SELECT * FROM tournament_days WHERE tournament_id=$1 ORDER BY day_index`,
          [t.id]
        ),
        query(
          `SELECT * FROM roster_entries WHERE tournament_id=$1 ORDER BY team, created_at`,
          [t.id]
        ),
        query(
          `SELECT * FROM matches WHERE tournament_id=$1 ORDER BY day_index, ordinal`,
          [t.id]
        ),
        query(
          `SELECT id, name, phone, team, notify_enabled, created_at
           FROM registrations WHERE tournament_id=$1`,
          [t.id]
        ),
        query(
          `SELECT DISTINCT m.day_index
             FROM matches m JOIN hole_results hr ON hr.match_id = m.id
            WHERE m.tournament_id=$1
              AND (hr.result IS NOT NULL OR hr.strokes_a IS NOT NULL OR hr.strokes_b IS NOT NULL)`,
          [t.id]
        ),
      ]);
    res.json({ ...t, days, roster, matches, registrations, scoredDays: scored.map((r) => r.day_index) });
  } catch (e) {
    next(e);
  }
});

// Update tournament settings (teams, notify settings, status).
router.patch("/tournaments/:id", async (req, res, next) => {
  try {
    await ownedTournament(req.params.id, req.userId);
    const f = req.body || {};
    const { rows } = await query(
      `UPDATE tournaments SET
         name = COALESCE($2, name),
         team_a_name = COALESCE($3, team_a_name),
         team_a_color = COALESCE($4, team_a_color),
         team_b_name = COALESCE($5, team_b_name),
         team_b_color = COALESCE($6, team_b_color),
         notify_settings = COALESCE($7, notify_settings),
         status = COALESCE($8, status)
       WHERE id = $1
       RETURNING *`,
      [
        req.params.id,
        f.name ?? null,
        f.teamA?.name ?? null,
        f.teamA?.color ?? null,
        f.teamB?.name ?? null,
        f.teamB?.color ?? null,
        f.notifySettings ? JSON.stringify(f.notifySettings) : null,
        f.status ?? null,
      ]
    );
    res.json(rows[0]);
  } catch (e) {
    next(e);
  }
});

// Reconfigure day formats/counts after creation. A day LOCKS once any of its
// holes has a score — locked days must be sent back unchanged (or omitted).
// Changing a day's team format clears that day's pairings (side sizes change).
router.put("/tournaments/:id/days", async (req, res, next) => {
  try {
    const t = await ownedTournament(req.params.id, req.userId);
    const incoming = Array.isArray(req.body?.days) ? req.body.days : null;
    if (!incoming) return res.status(400).json({ error: "days array required" });

    const clampInt = (v, def, lo, hi) => Math.min(Math.max(parseInt(v ?? def, 10) || def, lo), hi);

    const result = await withTransaction(async (c) => {
      const { rows: current } = await c.query(
        `SELECT * FROM tournament_days WHERE tournament_id=$1 ORDER BY day_index`, [t.id]);
      const { rows: scoredRows } = await c.query(
        `SELECT DISTINCT m.day_index
           FROM matches m JOIN hole_results hr ON hr.match_id = m.id
          WHERE m.tournament_id=$1
            AND (hr.result IS NOT NULL OR hr.strokes_a IS NOT NULL OR hr.strokes_b IS NOT NULL)`, [t.id]);
      const lockedSet = new Set(scoredRows.map((r) => r.day_index));

      for (const d of incoming) {
        const di = Number(d.day_index);
        const cur = current.find((x) => x.day_index === di);
        if (!cur) continue; // adding/removing whole days isn't supported here

        const { scoring, format } = normalizeDay(d);
        const pph = scoring === "match" ? clampInt(d.pph, cur.points_per_hole, 1, 10) : 1;
        const playAll = d.playAll !== false;
        const { rows: mrows } = await c.query(
          `SELECT id, ordinal FROM matches WHERE tournament_id=$1 AND day_index=$2 ORDER BY ordinal`, [t.id, di]);
        const count = clampInt(d.count, mrows.length, 1, 30);

        const changed = scoring !== cur.scoring || format !== cur.format ||
          pph !== cur.points_per_hole || playAll !== cur.play_all || count !== mrows.length;
        if (!changed) continue;
        if (lockedSet.has(di))
          throw Object.assign(new Error(`Day ${di + 1} already has scores and can't be changed`), { status: 409 });

        await c.query(
          `UPDATE tournament_days SET scoring=$3, format=$4, points_per_hole=$5, play_all=$6
            WHERE tournament_id=$1 AND day_index=$2`,
          [t.id, di, scoring, format, pph, playAll]);

        // Team format flip => match kind changes and existing pairings no longer fit.
        if (format !== cur.format) {
          await c.query(
            `UPDATE matches SET kind=$3, side_a=NULL, side_b=NULL WHERE tournament_id=$1 AND day_index=$2`,
            [t.id, di, matchKind(format)]);
        }

        if (count > mrows.length) {
          const values = [], params = [];
          let i = 1;
          for (let n = mrows.length + 1; n <= count; n++) {
            values.push(`($${i++},$${i++},$${i++},$${i++},$${i++})`);
            params.push(t.id, di, matchKind(format), `Match ${n}`, n);
          }
          await c.query(
            `INSERT INTO matches (tournament_id, day_index, kind, label, ordinal) VALUES ${values.join(",")}`, params);
        } else if (count < mrows.length) {
          const dropIds = mrows.slice(count).map((m) => m.id);
          await c.query(`DELETE FROM matches WHERE id = ANY($1)`, [dropIds]);
        }
      }

      const { rows: days } = await c.query(
        `SELECT * FROM tournament_days WHERE tournament_id=$1 ORDER BY day_index`, [t.id]);
      const { rows: matches } = await c.query(
        `SELECT * FROM matches WHERE tournament_id=$1 ORDER BY day_index, ordinal`, [t.id]);
      return { days, matches };
    });

    res.json(result);
  } catch (e) {
    next(e);
  }
});

// Add roster entries in bulk: { entries: [{ team, planned_name, phone }] }
router.post("/tournaments/:id/roster", async (req, res, next) => {
  try {
    await ownedTournament(req.params.id, req.userId);
    const entries = Array.isArray(req.body?.entries) ? req.body.entries : [];
    if (!entries.length)
      return res.status(400).json({ error: "entries array required" });

    const out = [];
    const skipped = [];
    for (const e of entries) {
      try {
        const phone = toE164(e.phone) || cleanLoose(e.phone);
        if (!phone || !["A", "B"].includes(e.team)) {
          skipped.push(e);
          continue;
        }
        const { rows } = await query(
          `INSERT INTO roster_entries (tournament_id, team, planned_name, phone)
           VALUES ($1,$2,$3,$4)
           ON CONFLICT (tournament_id, phone)
             DO UPDATE SET team = EXCLUDED.team, planned_name = EXCLUDED.planned_name
           RETURNING *`,
          [req.params.id, e.team, e.planned_name || null, phone]
        );
        out.push(rows[0]);
      } catch (err) {
        skipped.push({ ...e, error: err.message });
      }
    }
    res.status(201).json({ added: out, skipped });
  } catch (e) {
    next(e);
  }
});

// Remove a roster entry.
router.delete("/tournaments/:id/roster/:entryId", async (req, res, next) => {
  try {
    await ownedTournament(req.params.id, req.userId);
    await query(
      `DELETE FROM roster_entries WHERE id=$1 AND tournament_id=$2`,
      [req.params.entryId, req.params.id]
    );
    res.status(204).end();
  } catch (e) {
    next(e);
  }
});

// Update a match's label / player names: { label, sideA: [], sideB: [] }
router.patch("/tournaments/:id/matches/:matchId", async (req, res, next) => {
  try {
    await ownedTournament(req.params.id, req.userId);
    const f = req.body || {};
    const { rows } = await query(
      `UPDATE matches SET
         label = COALESCE($3, label),
         side_a = COALESCE($4, side_a),
         side_b = COALESCE($5, side_b)
       WHERE id = $1 AND tournament_id = $2
       RETURNING *`,
      [
        req.params.matchId,
        req.params.id,
        f.label ?? null,
        f.sideA ? JSON.stringify(f.sideA) : null,
        f.sideB ? JSON.stringify(f.sideB) : null,
      ]
    );
    if (!rows.length)
      return res.status(404).json({ error: "Match not found" });
    res.json(rows[0]);
  } catch (e) {
    next(e);
  }
});

// ---- courses (GolfKit at setup time only) --------------------------------

// Course search for the day editor. Light passthrough; organizer-initiated.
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

// Tee sets for a course (name + gender pairs the scorecard call needs).
router.get("/courses/:courseId/tees", async (req, res, next) => {
  try {
    if (!golfkitConfigured()) return res.status(503).json({ error: "Course data isn't configured" });
    const out = await golfkit("list_tees", { courseId: req.params.courseId });
    if (out.error) return res.status(502).json({ error: out.error.message || "Tee lookup failed" });
    const tees = out.data?.tees || out.data?.teeSets || [];
    res.json({ tees });
  } catch (e) { next(e); }
});

// Attach a course + tee to a day: fetches the scorecard + rating ONCE and
// snapshots them onto the day. Body: { courseId, courseName, tee, gender, net }
// Pass courseId:null to detach. Locked days (already scored) can't change.
router.put("/tournaments/:id/days/:dayIndex/course", async (req, res, next) => {
  try {
    const t = await ownedTournament(req.params.id, req.userId);
    const di = parseInt(req.params.dayIndex, 10);
    const { rows: dRows } = await query(
      `SELECT * FROM tournament_days WHERE tournament_id=$1 AND day_index=$2`, [t.id, di]);
    if (!dRows.length) return res.status(404).json({ error: "No such day" });

    const { rows: scored } = await query(
      `SELECT 1 FROM matches m JOIN hole_results hr ON hr.match_id = m.id
        WHERE m.tournament_id=$1 AND m.day_index=$2
          AND (hr.result IS NOT NULL OR hr.strokes_a IS NOT NULL OR hr.strokes_b IS NOT NULL) LIMIT 1`,
      [t.id, di]);
    if (scored.length)
      return res.status(409).json({ error: `Day ${di + 1} already has scores — its course is locked` });

    const f = req.body || {};
    if (!f.courseId) {
      const { rows } = await query(
        `UPDATE tournament_days SET course_id=NULL, course_name=NULL, tee_name=NULL, tee_gender=NULL,
                scorecard=NULL, net=false
          WHERE tournament_id=$1 AND day_index=$2 RETURNING *`, [t.id, di]);
      return res.json(rows[0]);
    }
    if (!golfkitConfigured()) return res.status(503).json({ error: "Course data isn't configured" });
    if (!f.tee) return res.status(400).json({ error: "tee is required" });

    const scorecard = await buildScorecard(String(f.courseId), String(f.tee), f.gender);
    const { rows } = await query(
      `UPDATE tournament_days SET course_id=$3, course_name=$4, tee_name=$5, tee_gender=$6,
              scorecard=$7, net=$8
        WHERE tournament_id=$1 AND day_index=$2 RETURNING *`,
      [t.id, di, String(f.courseId), f.courseName || null, String(f.tee),
       f.gender === "F" ? "F" : f.gender === "M" ? "M" : null,
       JSON.stringify(scorecard), f.net !== false]);
    res.json(rows[0]);
  } catch (e) { next(e); }
});

// Set a roster entry's handicap index (allocation is computed locally from
// each day's scorecard snapshot — no API call, works offline).
router.patch("/tournaments/:id/roster/:entryId", async (req, res, next) => {
  try {
    await ownedTournament(req.params.id, req.userId);
    const raw = req.body?.handicapIndex;
    let hi = null;
    if (raw !== null && raw !== undefined && raw !== "") {
      hi = Number(String(raw).replace("+", "-")); // "+2.4" (plus) stores as -2.4
      if (!Number.isFinite(hi) || hi < -10 || hi > 54)
        return res.status(400).json({ error: "handicapIndex must be between +10 and 54" });
    }
    const { rows } = await query(
      `UPDATE roster_entries SET handicap_index=$3 WHERE id=$2 AND tournament_id=$1 RETURNING *`,
      [req.params.id, req.params.entryId, hi]);
    if (!rows.length) return res.status(404).json({ error: "Roster entry not found" });
    res.json(rows[0]);
  } catch (e) { next(e); }
});

// Self-serve: a signed-in user without a gate pass requests one.
// Mints an unused pass tagged with their name so an admin sees who asked.
router.post("/request-access", async (req, res, next) => {
  const name = (req.body?.name || "").trim();
  if (!name) return res.status(400).json({ error: "Please enter your name." });
  try {
    // Free-for-all ON => issue a usable code instantly (self-serve).
    if (await isFreeForAll()) {
      const code = await uniqueCode("gate_passes");
      await query(
        `INSERT INTO gate_passes (code, status, created_by_clerk_id, requested_by, requested_by_clerk_id)
         VALUES ($1,'unused',$2,$3,$2)`,
        [code, req.userId, name]
      );
      return res.status(201).json({ code });
    }

    // Otherwise create a PENDING request — no usable code until an admin approves.
    const code = await uniqueCode("gate_passes");
    const { rows } = await query(
      `INSERT INTO gate_passes (code, status, created_by_clerk_id, requested_by, requested_by_clerk_id)
       VALUES ($1,'pending',$2,$3,$2)
       RETURNING id`,
      [code, req.userId, name]
    );
    await notifyAdmins({
      type: "pass_request",
      title: "New gate pass request",
      body: `${name} is requesting access to create a tournament.`,
      data: { passId: rows[0].id, requestedBy: name },
    }).catch((e) => console.error("[notifyAdmins]", e.message));

    res.status(201).json({ status: "pending" });
  } catch (e) {
    next(e);
  }
});

// Delete a tournament the organizer owns (and everything under it).
router.delete("/tournaments/:id", async (req, res, next) => {
  try {
    await ownedTournament(req.params.id, req.userId); // throws if not owner
    await withTransaction(async (c) => {
      // Release the gate pass FK (no cascade), then cascade-delete the rest.
      await c.query(`UPDATE gate_passes SET tournament_id=NULL WHERE tournament_id=$1`, [req.params.id]);
      await c.query(`DELETE FROM tournaments WHERE id=$1`, [req.params.id]);
    });
    res.json({ deleted: true });
  } catch (e) {
    next(e);
  }
});

export default router;
