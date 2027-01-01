// ============================================================
//  Scoring + board routes
//
//  - GET  /api/score/:code/board                 live board snapshot
//  - PUT  /api/score/matches/:matchId/holes/:n   score one hole (offline-safe)
//  - PUT  /api/score/batch                        flush an outbox of writes
//
//  Writes are idempotent upserts keyed by (match_id, hole) with
//  last-writer-wins by client timestamp, so retries and out-of-order
//  delivery from a flaky course connection can never corrupt state.
// ============================================================

import { Router } from "express";
import { requireAuth, attachClerkUser, primaryPhone } from "../middleware/auth.js";
import { query, withTransaction } from "../db/pool.js";
import { ensureRegistrations } from "../lib/registrations.js";
import { deriveBoard } from "../lib/scoring.js";
import { emitBoard, emitEvent } from "../lib/realtime.js";
import { notify, detectEvents } from "../lib/notify.js";
import { courseHandicap, allocateStrokes } from "../lib/handicap.js";

const router = Router();
router.use(requireAuth, attachClerkUser);

// ---- load helpers --------------------------------------------------------

async function loadTournamentByCode(code) {
  const { rows } = await query(`SELECT * FROM tournaments WHERE code = $1`, [code]);
  return rows[0] || null;
}

async function loadNamesById(tournamentId) {
  const [{ rows: roster }, { rows: regs }] = await Promise.all([
    query(`SELECT id, planned_name FROM roster_entries WHERE tournament_id = $1`, [tournamentId]),
    query(`SELECT roster_entry_id, name FROM registrations WHERE tournament_id = $1`, [tournamentId]),
  ]);
  const names = {};
  for (const r of roster) names[r.id] = r.planned_name || null;
  for (const g of regs) if (g.roster_entry_id) names[g.roster_entry_id] = g.name; // joined name wins
  return names;
}

// Assemble + derive the full board for a tournament row.
async function buildBoard(t) {
  const [{ rows: days }, { rows: matches }, { rows: holes }, { rows: events }, namesById] =
    await Promise.all([
      query(`SELECT * FROM tournament_days WHERE tournament_id = $1 ORDER BY day_index`, [t.id]),
      query(`SELECT * FROM matches WHERE tournament_id = $1 ORDER BY day_index, ordinal`, [t.id]),
      query(
        `SELECT hr.match_id, hr.hole, hr.result, hr.strokes_a, hr.strokes_b
           FROM hole_results hr
           JOIN matches m ON m.id = hr.match_id
          WHERE m.tournament_id = $1`,
        [t.id]
      ),
      query(
        `SELECT text, dot, match_id, hole, created_at
           FROM match_events WHERE tournament_id = $1
          ORDER BY created_at DESC LIMIT 14`,
        [t.id]
      ),
      loadNamesById(t.id),
    ]);

  const holesByMatch = {};
  for (const h of holes) (holesByMatch[h.match_id] ||= []).push(h);

  const board = deriveBoard({ tournament: t, days, matches, holesByMatch, namesById, events });

  // Drop 1 additive payload: course context per day + recent moments.
  board.dayMeta = days.map((d) => ({
    dayIndex: d.day_index,
    courseName: d.course_name || null,
    teeName: d.tee_name || null,
    net: !!d.net,
    hasCourse: !!d.scorecard,
    par: d.scorecard?.totals?.par ?? null,
    yards: d.scorecard?.totals?.yards ?? null,
  }));
  const { rows: moments } = await query(
    `SELECT id, match_id, roster_entry_id, player_name, hole, kind, source, value, unit, created_at
       FROM moments WHERE tournament_id = $1 ORDER BY created_at DESC LIMIT 20`,
    [t.id]
  );
  board.moments = moments;
  return { board, events };
}

// ---- permission ----------------------------------------------------------

// Which matches (if any) is this user playing in, and on which side?
// Used to surface a "your match" quick-link and to scope stroke entry.
async function findUserMatches(userId, tournamentId) {
  const { rows } = await query(
    `SELECT roster_entry_id FROM registrations WHERE tournament_id = $1 AND player_clerk_id = $2`,
    [tournamentId, userId]
  );
  const reId = rows[0]?.roster_entry_id;
  if (!reId) return [];
  const { rows: ms } = await query(
    `SELECT id, side_a, side_b FROM matches WHERE tournament_id = $1 ORDER BY day_index, ordinal`,
    [tournamentId]
  );
  const out = [];
  for (const m of ms) {
    const inA = (m.side_a || []).map(String).includes(String(reId));
    const inB = (m.side_b || []).map(String).includes(String(reId));
    if (inA || inB) out.push({ id: m.id, side: inA ? "A" : "B" });
  }
  return out;
}

// Can this user score this match? Organizer => any match in their tournament.
// Player => only a match they're in (their roster_entry_id on either side).
async function canScore(userId, match, tournament) {
  if (tournament.organizer_clerk_id === userId) return true;
  const { rows } = await query(
    `SELECT roster_entry_id FROM registrations
      WHERE tournament_id = $1 AND player_clerk_id = $2`,
    [tournament.id, userId]
  );
  const reId = rows[0]?.roster_entry_id;
  if (!reId) return false;
  const ids = [...(match.side_a || []), ...(match.side_b || [])].map(String);
  return ids.includes(String(reId));
}

// ---- the offline-safe upsert --------------------------------------------

function safeTs(v) {
  const d = v ? new Date(v) : new Date();
  return isNaN(d.getTime()) ? new Date() : d;
}

// Apply one hole write inside a transaction client. Returns the written row
// (or null if a newer value already won). Appends a ticker event on change.
async function applyHole(c, { match, tournament, hole, result, clientTs, updatedBy, namesById }) {
  const ts = safeTs(clientTs);
  const res = ["A", "B", "T"].includes(result) ? result : null;

  const { rows } = await c.query(
    `INSERT INTO hole_results (match_id, hole, result, updated_by, client_ts, updated_at)
     VALUES ($1,$2,$3,$4,$5, now())
     ON CONFLICT (match_id, hole) DO UPDATE
       SET result = EXCLUDED.result,
           updated_by = EXCLUDED.updated_by,
           client_ts = EXCLUDED.client_ts,
           updated_at = now()
       WHERE EXCLUDED.client_ts >= hole_results.client_ts
     RETURNING *`,
    [match.id, hole, res, updatedBy, ts.toISOString()]
  );

  // No row => a newer client_ts already stored. Idempotent success, no event.
  if (!rows.length) return null;

  // Build a ticker event for this change (skip pure clears).
  if (res) {
    const nm = (side) =>
      (side || []).map((id) => namesById[id]).filter(Boolean).join(" & ");
    const nameA = nm(match.side_a) || tournament.team_a_name;
    const nameB = nm(match.side_b) || tournament.team_b_name;
    const winner = res === "A" ? nameA : res === "B" ? nameB : null;
    const text =
      `${nameA} v ${nameB} · ` +
      (winner ? `hole ${hole} to ${winner}` : `hole ${hole} halved`);
    const dot =
      res === "A" ? tournament.team_a_color : res === "B" ? tournament.team_b_color : null;
    await c.query(
      `INSERT INTO match_events (tournament_id, match_id, hole, text, dot)
       VALUES ($1,$2,$3,$4,$5)`,
      [tournament.id, match.id, hole, text, dot]
    );
  }
  return rows[0];
}

// Apply one stroke-diff write (one pair's strokes for one hole). Each side has
// its own LWW clock so the two pairs sharing a hole row never clobber each
// other. strokes=null clears that side. No ticker event (board-level only).
async function applyStroke(c, { match, hole, side, strokes, clientTs }) {
  const ts = safeTs(clientTs);
  const val = Number.isFinite(strokes) && strokes >= 1 && strokes <= 30 ? Math.round(strokes) : null;
  const col = side === "B" ? "strokes_b" : "strokes_a";
  const tcol = side === "B" ? "client_ts_b" : "client_ts_a";

  const { rows } = await c.query(
    `INSERT INTO hole_results (match_id, hole, ${col}, ${tcol}, updated_at)
     VALUES ($1,$2,$3,$4, now())
     ON CONFLICT (match_id, hole) DO UPDATE
       SET ${col} = EXCLUDED.${col},
           ${tcol} = EXCLUDED.${tcol},
           updated_at = now()
       WHERE hole_results.${tcol} IS NULL OR EXCLUDED.${tcol} >= hole_results.${tcol}
     RETURNING *`,
    [match.id, hole, val, ts.toISOString()]
  );
  return rows[0] || null;
}

// ---- gross entry (Drop 1) -------------------------------------------------

const MOMENT_FOR_DIFF = { "-1": "birdie", "-2": "eagle", "-3": "albatross" };
const HONOR_KINDS = ["chip_in", "sandy", "snake"];
const MEASURED_KINDS = ["long_drive", "closest_pin"];

// One player's gross for one hole — same idempotent LWW upsert pattern.
async function applyGrossOne(c, { match, rosterEntryId, hole, gross, putts, clientTs, updatedBy }) {
  const ts = safeTs(clientTs);
  const val = Number.isFinite(gross) && gross >= 1 && gross <= 20 ? Math.round(gross) : null;
  const pv = Number.isFinite(putts) && putts >= 0 && putts <= 10 ? Math.round(putts) : null;
  const { rows } = await c.query(
    `INSERT INTO hole_scores (match_id, roster_entry_id, hole, gross, putts, client_ts, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7, now())
     ON CONFLICT (match_id, roster_entry_id, hole) DO UPDATE
       SET gross = EXCLUDED.gross, putts = EXCLUDED.putts, client_ts = EXCLUDED.client_ts,
           updated_by = EXCLUDED.updated_by, updated_at = now()
       WHERE EXCLUDED.client_ts >= hole_scores.client_ts
     RETURNING *`,
    [match.id, rosterEntryId, hole, val, pv, ts.toISOString(), updatedBy]
  );
  return rows[0] || null;
}

// The automatic snake: three putts is three putts, no honor system needed.
async function syncSnakeMoment(c, { tournament, match, rosterEntryId, hole, putts, playerName }) {
  await c.query(
    `DELETE FROM moments WHERE match_id=$1 AND roster_entry_id=$2 AND hole=$3 AND kind='snake' AND source='auto'`,
    [match.id, rosterEntryId, hole]);
  if (!Number.isFinite(putts) || putts < 3) return;
  await c.query(
    `INSERT INTO moments (tournament_id, match_id, roster_entry_id, player_name, hole, kind, source, value, unit)
     VALUES ($1,$2,$3,$4,$5,'snake','auto',$6,'putts') ON CONFLICT DO NOTHING`,
    [tournament.id, match.id, rosterEntryId, playerName || null, hole, putts]);
  await c.query(
    `INSERT INTO match_events (tournament_id, match_id, hole, text, dot) VALUES ($1,$2,$3,$4,NULL)`,
    [tournament.id, match.id, hole, `${playerName || "Someone"} \u{1F40D} ${putts}-putts ${hole}`]);
}

// Recompute the auto moment (birdie/eagle/albatross/ace) for one player-hole
// from the stored gross, and keep the ticker honest when a score is edited.
async function syncAutoMoment(c, { tournament, match, rosterEntryId, hole, gross, par, playerName, teamDot }) {
  await c.query(
    `DELETE FROM moments WHERE match_id=$1 AND roster_entry_id=$2 AND hole=$3 AND source='auto'`,
    [match.id, rosterEntryId, hole]
  );
  if (!Number.isFinite(gross) || !Number.isFinite(par)) return null;
  const kind = gross === 1 ? "ace" : MOMENT_FOR_DIFF[String(gross - par)];
  if (!kind) return null;
  await c.query(
    `INSERT INTO moments (tournament_id, match_id, roster_entry_id, player_name, hole, kind, source)
     VALUES ($1,$2,$3,$4,$5,$6,'auto') ON CONFLICT DO NOTHING`,
    [tournament.id, match.id, rosterEntryId, playerName || null, hole, kind]
  );
  const label = kind === "ace" ? "ACE on" : kind === "albatross" ? "albatross on" : `${kind} on`;
  await c.query(
    `INSERT INTO match_events (tournament_id, match_id, hole, text, dot) VALUES ($1,$2,$3,$4,$5)`,
    [tournament.id, match.id, hole, `${playerName || "Someone"} — ${label} ${hole}`, teamDot || null]
  );
  return kind;
}

// With both singles sides' gross in for a hole, derive the match-play result
// (net when the day says so and a scorecard is attached) and write it through
// the EXISTING result path, so the board engine never changes.
function deriveSinglesResult({ day, rosterById, aId, bId, grossA, grossB, hole }) {
  if (!Number.isFinite(grossA) || !Number.isFinite(grossB)) return null;
  let na = grossA, nb = grossB;
  const sc = day.scorecard;
  if (day.net && sc) {
    const strokes = (id) => {
      const hi = rosterById[id]?.handicap_index;
      if (hi == null) return 0;
      const ch = courseHandicap(hi, sc.slope, sc.rating, sc.totals?.par);
      return ch == null ? 0 : allocateStrokes(ch, sc.si)[hole - 1] || 0;
    };
    na -= strokes(aId);
    nb -= strokes(bId);
  }
  return na < nb ? "A" : nb < na ? "B" : "T";
}

async function loadRosterById(tournamentId) {
  const { rows } = await query(
    `SELECT id, team, planned_name, handicap_index FROM roster_entries WHERE tournament_id = $1`,
    [tournamentId]
  );
  return Object.fromEntries(rows.map((r) => [String(r.id), r]));
}

// ---- routes --------------------------------------------------------------

// Live board snapshot for a tournament code.
router.get("/:code/board", async (req, res, next) => {
  try {
    const t = await loadTournamentByCode(String(req.params.code).trim());
    if (!t) return res.status(404).json({ error: "No tournament with that code" });
    const { board } = await buildBoard(t);
    // Auto-link organizers/players who are on the roster but never formally
    // joined, so the "your match" pill resolves for their own tournaments too.
    await ensureRegistrations(req.userId, primaryPhone(req.clerkUser));
    const mine = await findUserMatches(req.userId, t.id);
    board.yourMatchIds = mine.map((x) => x.id);
    board.yourSides = Object.fromEntries(mine.map((x) => [x.id, x.side]));
    board.canScoreAll = t.organizer_clerk_id === req.userId;
    res.json(board);
  } catch (e) {
    next(e);
  }
});

// Score a single hole.
router.put("/matches/:matchId/holes/:hole", async (req, res, next) => {
  try {
    const hole = parseInt(req.params.hole, 10);
    if (!(hole >= 1 && hole <= 18))
      return res.status(400).json({ error: "hole must be 1..18" });

    const { rows: mRows } = await query(`SELECT * FROM matches WHERE id = $1`, [req.params.matchId]);
    const match = mRows[0];
    if (!match) return res.status(404).json({ error: "Match not found" });

    const { rows: tRows } = await query(`SELECT * FROM tournaments WHERE id = $1`, [match.tournament_id]);
    const tournament = tRows[0];

    if (!(await canScore(req.userId, match, tournament)))
      return res.status(403).json({ error: "You can only score your own match" });

    const isStroke = req.body?.side === "A" || req.body?.side === "B";

    // For stroke-diff, a player may only enter their OWN pair's side.
    if (isStroke && tournament.organizer_clerk_id !== req.userId) {
      const { rows } = await query(
        `SELECT roster_entry_id FROM registrations WHERE tournament_id = $1 AND player_clerk_id = $2`,
        [tournament.id, req.userId]
      );
      const reId = String(rows[0]?.roster_entry_id);
      const userSide = (match.side_a || []).map(String).includes(reId) ? "A"
        : (match.side_b || []).map(String).includes(reId) ? "B" : null;
      if (userSide !== req.body.side)
        return res.status(403).json({ error: "You can only enter your own pair's score" });
    }

    const namesById = await loadNamesById(tournament.id);

    // Snapshot before the write so we can detect newsworthy transitions.
    const { board: beforeBoard } = await buildBoard(tournament);

    await withTransaction((c) =>
      isStroke
        ? applyStroke(c, { match, hole, side: req.body.side, strokes: Number(req.body.strokes), clientTs: req.body?.clientTs })
        : applyHole(c, {
            match,
            tournament,
            hole,
            result: req.body?.result ?? null,
            clientTs: req.body?.clientTs,
            updatedBy: req.userId,
            namesById,
          })
    );

    const { board, events } = await buildBoard(tournament);

    // Fire notifications for match-final / lead-change / day-end transitions;
    // stroke-day events also land in the ticker feed (match-play holes already do).
    const transitions = detectEvents(beforeBoard, board);
    for (const e of transitions) {
      if (e.ticker) {
        await query(
          `INSERT INTO match_events (tournament_id, match_id, hole, text, dot) VALUES ($1,NULL,NULL,$2,$3)`,
          [tournament.id, e.body, e.dot || null]
        ).catch((err) => console.error("[ticker]", err.message));
        board.ticker = [
          { id: `tk-${Date.now()}`, text: e.body, hole: null, side: e.dot === tournament.team_a_color ? "A" : e.dot === tournament.team_b_color ? "B" : null },
          ...(board.ticker || []),
        ].slice(0, 8);
      }
      notify(tournament, e).catch((err) => console.error("[notify]", err.message));
    }

    emitBoard(tournament.code, board);
    if (events[0]) emitEvent(tournament.code, events[0]);

    res.json(board);
  } catch (e) {
    next(e);
  }
});

// Enter gross strokes for a hole: { entries: [{ rosterEntryId, gross }], clientTs }
// Singles + both sides in => the hole result is derived and written through
// the normal result path (net if the day is net and has a scorecard).
router.put("/matches/:matchId/holes/:hole/gross", async (req, res, next) => {
  try {
    const hole = parseInt(req.params.hole, 10);
    if (!(hole >= 1 && hole <= 18)) return res.status(400).json({ error: "hole must be 1..18" });
    const entries = Array.isArray(req.body?.entries) ? req.body.entries : [];
    if (!entries.length) return res.status(400).json({ error: "entries array required" });

    const { rows: mRows } = await query(`SELECT * FROM matches WHERE id = $1`, [req.params.matchId]);
    const match = mRows[0];
    if (!match) return res.status(404).json({ error: "Match not found" });
    const { rows: tRows } = await query(`SELECT * FROM tournaments WHERE id = $1`, [match.tournament_id]);
    const tournament = tRows[0];
    if (!(await canScore(req.userId, match, tournament)))
      return res.status(403).json({ error: "You can only score your own match" });

    const sideIds = [...(match.side_a || []), ...(match.side_b || [])].map(String);
    for (const e of entries)
      if (!sideIds.includes(String(e.rosterEntryId)))
        return res.status(400).json({ error: "rosterEntryId is not in this match" });

    const { rows: dRows } = await query(
      `SELECT * FROM tournament_days WHERE tournament_id=$1 AND day_index=$2`,
      [tournament.id, match.day_index]
    );
    const day = dRows[0] || {};
    const rosterById = await loadRosterById(tournament.id);
    const namesById = await loadNamesById(tournament.id);
    const { board: beforeBoard } = await buildBoard(tournament);

    await withTransaction(async (c) => {
      for (const e of entries) {
        const gross = e.gross == null ? null : Number(e.gross);
        const putts = e.putts == null ? null : Number(e.putts);
        await applyGrossOne(c, {
          match, rosterEntryId: e.rosterEntryId, hole,
          gross, putts, clientTs: req.body?.clientTs, updatedBy: req.userId,
        });
        const entryId = String(e.rosterEntryId);
        const team = rosterById[entryId]?.team;
        await syncSnakeMoment(c, {
          tournament, match, rosterEntryId: e.rosterEntryId, hole,
          putts: Number.isFinite(putts) ? putts : NaN,
          playerName: namesById[entryId] || rosterById[entryId]?.planned_name,
        });
        await syncAutoMoment(c, {
          tournament, match, rosterEntryId: e.rosterEntryId, hole,
          gross: Number.isFinite(gross) ? gross : NaN,
          par: Number(day.scorecard?.par?.[hole - 1]),
          playerName: namesById[entryId] || rosterById[entryId]?.planned_name,
          teamDot: team === "A" ? tournament.team_a_color : team === "B" ? tournament.team_b_color : null,
        });
      }

      // Singles match-play day: derive the hole result when both gross are in.
      if (match.kind === "singles" && (day.scoring || "match") === "match") {
        const aId = String((match.side_a || [])[0] || "");
        const bId = String((match.side_b || [])[0] || "");
        if (aId && bId) {
          const { rows: g } = await c.query(
            `SELECT roster_entry_id, gross FROM hole_scores WHERE match_id=$1 AND hole=$2`,
            [match.id, hole]
          );
          const by = Object.fromEntries(g.map((r) => [String(r.roster_entry_id), r.gross]));
          const result = deriveSinglesResult({
            day, rosterById, aId, bId,
            grossA: Number(by[aId]), grossB: Number(by[bId]), hole,
          });
          // Both in => derived result; either missing => clear the hole.
          await applyHole(c, {
            match, tournament, hole, result,
            clientTs: req.body?.clientTs, updatedBy: req.userId, namesById,
          });
        }
      }
    });

    const { board, events } = await buildBoard(tournament);
    for (const e of detectEvents(beforeBoard, board)) {
      if (e.ticker) {
        await query(
          `INSERT INTO match_events (tournament_id, match_id, hole, text, dot) VALUES ($1,NULL,NULL,$2,$3)`,
          [tournament.id, e.body, e.dot || null]
        ).catch((err) => console.error("[ticker]", err.message));
      }
      notify(tournament, e).catch((err) => console.error("[notify]", err.message));
    }
    emitBoard(tournament.code, board);
    if (events[0]) emitEvent(tournament.code, events[0]);
    res.json(board);
  } catch (e) { next(e); }
});

// A match's gross sheet + the per-player stroke dots the Entry screen shows.
router.get("/matches/:matchId/gross", async (req, res, next) => {
  try {
    const { rows: mRows } = await query(`SELECT * FROM matches WHERE id = $1`, [req.params.matchId]);
    const match = mRows[0];
    if (!match) return res.status(404).json({ error: "Match not found" });
    const { rows: dRows } = await query(
      `SELECT * FROM tournament_days WHERE tournament_id=$1 AND day_index=$2`,
      [match.tournament_id, match.day_index]
    );
    const day = dRows[0] || {};
    const rosterById = await loadRosterById(match.tournament_id);
    const { rows: scores } = await query(
      `SELECT roster_entry_id, hole, gross, putts FROM hole_scores WHERE match_id=$1`, [match.id]);

    const players = [...(match.side_a || []).map((id) => ({ id: String(id), side: "A" })),
                     ...(match.side_b || []).map((id) => ({ id: String(id), side: "B" }))]
      .map((p) => {
        const r = rosterById[p.id] || {};
        const sc = day.scorecard;
        const ch = sc && r.handicap_index != null
          ? courseHandicap(r.handicap_index, sc.slope, sc.rating, sc.totals?.par) : null;
        return {
          rosterEntryId: p.id, side: p.side,
          name: r.planned_name || null,
          handicapIndex: r.handicap_index,
          courseHandicap: ch,
          strokesByHole: ch == null ? null : allocateStrokes(ch, sc.si),
          gross: Object.fromEntries(scores.filter((s) => String(s.roster_entry_id) === p.id)
            .map((s) => [s.hole, s.gross])),
          putts: Object.fromEntries(scores.filter((s) => String(s.roster_entry_id) === p.id && s.putts != null)
            .map((s) => [s.hole, s.putts])),
        };
      });

    res.json({
      matchId: match.id,
      net: !!day.net,
      courseId: day.course_id || null,
      tee: day.tee_name || null,
      teeGender: day.tee_gender || null,
      scorecard: day.scorecard
        ? { par: day.scorecard.par, yards: day.scorecard.yards, si: day.scorecard.si,
            totals: day.scorecard.totals, courseName: day.course_name, teeName: day.tee_name }
        : null,
      players,
    });
  } catch (e) { next(e); }
});

// Honor-system moment: { kind: chip_in|sandy|snake, rosterEntryId }
router.post("/matches/:matchId/holes/:hole/moments", async (req, res, next) => {
  try {
    const hole = parseInt(req.params.hole, 10);
    if (!(hole >= 1 && hole <= 18)) return res.status(400).json({ error: "hole must be 1..18" });
    const kind = String(req.body?.kind || "");
    const measured = MEASURED_KINDS.includes(kind);
    if (!HONOR_KINDS.includes(kind) && !measured)
      return res.status(400).json({ error: "kind must be chip_in, sandy, snake, long_drive or closest_pin" });
    const value = req.body?.value == null ? null : Number(req.body.value);
    if (measured && !Number.isFinite(value)) return res.status(400).json({ error: "value required for measured moments" });

    const { rows: mRows } = await query(`SELECT * FROM matches WHERE id = $1`, [req.params.matchId]);
    const match = mRows[0];
    if (!match) return res.status(404).json({ error: "Match not found" });
    const { rows: tRows } = await query(`SELECT * FROM tournaments WHERE id = $1`, [match.tournament_id]);
    const tournament = tRows[0];
    if (!(await canScore(req.userId, match, tournament)))
      return res.status(403).json({ error: "Not your match" });

    const entryId = String(req.body?.rosterEntryId || "");
    const sideIds = [...(match.side_a || []), ...(match.side_b || [])].map(String);
    if (!sideIds.includes(entryId)) return res.status(400).json({ error: "rosterEntryId is not in this match" });

    const rosterById = await loadRosterById(tournament.id);
    const namesById = await loadNamesById(tournament.id);
    const name = namesById[entryId] || rosterById[entryId]?.planned_name || "Someone";
    const team = rosterById[entryId]?.team;
    const dot = kind === "snake" ? null
      : team === "A" ? tournament.team_a_color : team === "B" ? tournament.team_b_color : null;

    const { rows } = await query(
      `INSERT INTO moments (tournament_id, match_id, roster_entry_id, player_name, hole, kind, source, value, unit, geo, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING RETURNING *`,
      [tournament.id, match.id, entryId, name, hole, kind, measured ? "measured" : "honor",
       value, measured ? (req.body?.unit ? String(req.body.unit).slice(0, 12) : "yds") : null,
       req.body?.geo ? JSON.stringify(req.body.geo) : null, req.userId]
    );
    if (rows.length) {
      const verb = kind === "chip_in" ? "chips in on" : kind === "sandy" ? "gets up and down from the sand on"
        : kind === "long_drive" ? `bombs one ${value} yards on` : kind === "closest_pin" ? `sticks it to ${value} ft on` : "three-putts";
      await query(
        `INSERT INTO match_events (tournament_id, match_id, hole, text, dot) VALUES ($1,$2,$3,$4,$5)`,
        [tournament.id, match.id, hole, `${name} ${verb} ${hole}`, dot]
      );
      const { board, events } = await buildBoard(tournament);
      emitBoard(tournament.code, board);
      if (events[0]) emitEvent(tournament.code, events[0]);
    }
    res.status(rows.length ? 201 : 200).json(rows[0] || { duplicate: true });
  } catch (e) { next(e); }
});

// Remove a moment (its creator or the organizer).
router.delete("/moments/:momentId", async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT mo.*, t.organizer_clerk_id, t.code FROM moments mo
         JOIN tournaments t ON t.id = mo.tournament_id WHERE mo.id = $1`,
      [req.params.momentId]
    );
    const mo = rows[0];
    if (!mo) return res.status(404).json({ error: "Moment not found" });
    if (mo.created_by !== req.userId && mo.organizer_clerk_id !== req.userId)
      return res.status(403).json({ error: "Not yours to remove" });
    await query(`DELETE FROM moments WHERE id = $1`, [req.params.momentId]);
    res.status(204).end();
  } catch (e) { next(e); }
});

// All of a tournament's moments (the Moments screen).
router.get("/:code/moments", async (req, res, next) => {
  try {
    const t = await loadTournamentByCode(String(req.params.code).trim());
    if (!t) return res.status(404).json({ error: "No tournament with that code" });
    const { rows } = await query(
      `SELECT id, match_id, roster_entry_id, player_name, hole, kind, source, value, unit, created_at
         FROM moments WHERE tournament_id = $1 ORDER BY created_at DESC LIMIT 200`,
      [t.id]
    );
    res.json({ moments: rows });
  } catch (e) { next(e); }
});

// Flush an outbox: { writes: [{ matchId, hole, result, clientTs }] }.
// Permission is checked per match; touched tournaments are recomputed once.
router.put("/batch", async (req, res, next) => {
  try {
    const writes = Array.isArray(req.body?.writes) ? req.body.writes : [];
    if (!writes.length) return res.status(400).json({ error: "writes array required" });
    if (writes.length > 200) return res.status(413).json({ error: "Too many writes (max 200)" });

    const matchCache = {};
    const tourCache = {};
    const namesCache = {};
    const regCache = {};
    const rosterCache = {};
    const dayCache = {};
    const touched = {};
    const accepted = [];
    const rejected = [];

    // Snapshot before-boards for any tournament these writes touch.
    const beforeBoards = {};
    {
      const matchIds = [...new Set(writes.map((w) => w.matchId).filter(Boolean))];
      if (matchIds.length) {
        const { rows } = await query(
          `SELECT DISTINCT t.* FROM tournaments t JOIN matches m ON m.tournament_id = t.id WHERE m.id = ANY($1)`,
          [matchIds]
        );
        for (const t of rows) { const { board } = await buildBoard(t); beforeBoards[t.code] = board; }
      }
    }

    await withTransaction(async (c) => {
      for (const w of writes) {
        const hole = parseInt(w.hole, 10);
        if (!(hole >= 1 && hole <= 18)) { rejected.push({ ...w, reason: "bad hole" }); continue; }

        let match = matchCache[w.matchId];
        if (!match) {
          const { rows } = await c.query(`SELECT * FROM matches WHERE id = $1`, [w.matchId]);
          match = rows[0];
          matchCache[w.matchId] = match || null;
        }
        if (!match) { rejected.push({ ...w, reason: "no match" }); continue; }

        let tournament = tourCache[match.tournament_id];
        if (!tournament) {
          const { rows } = await c.query(`SELECT * FROM tournaments WHERE id = $1`, [match.tournament_id]);
          tournament = rows[0];
          tourCache[match.tournament_id] = tournament;
        }

        if (!(await canScore(req.userId, match, tournament))) {
          rejected.push({ ...w, reason: "forbidden" });
          continue;
        }

        // Gross writes ride the same outbox: { matchId, hole, rosterEntryId, gross, clientTs }
        const isGross = w.rosterEntryId !== undefined;
        if (isGross) {
          const sideIds = [...(match.side_a || []), ...(match.side_b || [])].map(String);
          if (!sideIds.includes(String(w.rosterEntryId))) { rejected.push({ ...w, reason: "not in match" }); continue; }
          if (!namesCache[tournament.id]) namesCache[tournament.id] = await loadNamesById(tournament.id);
          if (!rosterCache[tournament.id]) rosterCache[tournament.id] = await loadRosterById(tournament.id);
          if (!dayCache[`${tournament.id}:${match.day_index}`]) {
            const { rows } = await c.query(
              `SELECT * FROM tournament_days WHERE tournament_id=$1 AND day_index=$2`,
              [tournament.id, match.day_index]);
            dayCache[`${tournament.id}:${match.day_index}`] = rows[0] || {};
          }
          const day = dayCache[`${tournament.id}:${match.day_index}`];
          const rosterById = rosterCache[tournament.id];
          const gross = w.gross == null ? null : Number(w.gross);
          const putts = w.putts == null ? null : Number(w.putts);
          await applyGrossOne(c, { match, rosterEntryId: w.rosterEntryId, hole, gross, putts, clientTs: w.clientTs, updatedBy: req.userId });
          await syncSnakeMoment(c, {
            tournament, match, rosterEntryId: w.rosterEntryId, hole,
            putts: Number.isFinite(putts) ? putts : NaN,
            playerName: namesCache[tournament.id][String(w.rosterEntryId)] || rosterCache[tournament.id][String(w.rosterEntryId)]?.planned_name,
          });
          const entryId = String(w.rosterEntryId);
          const team = rosterById[entryId]?.team;
          await syncAutoMoment(c, {
            tournament, match, rosterEntryId: w.rosterEntryId, hole,
            gross: Number.isFinite(gross) ? gross : NaN,
            par: Number(day.scorecard?.par?.[hole - 1]),
            playerName: namesCache[tournament.id][entryId] || rosterById[entryId]?.planned_name,
            teamDot: team === "A" ? tournament.team_a_color : team === "B" ? tournament.team_b_color : null,
          });
          if (match.kind === "singles" && (day.scoring || "match") === "match") {
            const aId = String((match.side_a || [])[0] || "");
            const bId = String((match.side_b || [])[0] || "");
            if (aId && bId) {
              const { rows: g } = await c.query(
                `SELECT roster_entry_id, gross FROM hole_scores WHERE match_id=$1 AND hole=$2`, [match.id, hole]);
              const by = Object.fromEntries(g.map((r) => [String(r.roster_entry_id), r.gross]));
              const result = deriveSinglesResult({
                day, rosterById, aId, bId, grossA: Number(by[aId]), grossB: Number(by[bId]), hole,
              });
              await applyHole(c, { match, tournament, hole, result, clientTs: w.clientTs, updatedBy: req.userId, namesById: namesCache[tournament.id] });
            }
          }
          touched[tournament.code] = tournament;
          accepted.push({ matchId: w.matchId, hole });
          continue;
        }

        const isStroke = w.side === "A" || w.side === "B";
        if (isStroke && tournament.organizer_clerk_id !== req.userId) {
          if (!(tournament.id in regCache)) {
            const { rows } = await c.query(
              `SELECT roster_entry_id FROM registrations WHERE tournament_id = $1 AND player_clerk_id = $2`,
              [tournament.id, req.userId]
            );
            regCache[tournament.id] = String(rows[0]?.roster_entry_id);
          }
          const reId = regCache[tournament.id];
          const userSide = (match.side_a || []).map(String).includes(reId) ? "A"
            : (match.side_b || []).map(String).includes(reId) ? "B" : null;
          if (userSide !== w.side) { rejected.push({ ...w, reason: "wrong side" }); continue; }
        }

        if (!namesCache[tournament.id]) namesCache[tournament.id] = await loadNamesById(tournament.id);

        if (isStroke) {
          await applyStroke(c, { match, hole, side: w.side, strokes: Number(w.strokes), clientTs: w.clientTs });
        } else {
          await applyHole(c, {
            match,
            tournament,
            hole,
            result: w.result ?? null,
            clientTs: w.clientTs,
            updatedBy: req.userId,
            namesById: namesCache[tournament.id],
          });
        }
        touched[tournament.code] = tournament;
        accepted.push({ matchId: w.matchId, hole });
      }
    });

    const boards = {};
    for (const code of Object.keys(touched)) {
      const t = touched[code];
      const { board } = await buildBoard(t);
      boards[code] = board;
      if (beforeBoards[code]) {
        for (const e of detectEvents(beforeBoards[code], board)) {
          if (e.ticker) {
            await query(
              `INSERT INTO match_events (tournament_id, match_id, hole, text, dot) VALUES ($1,NULL,NULL,$2,$3)`,
              [t.id, e.body, e.dot || null]
            ).catch((err) => console.error("[ticker]", err.message));
            board.ticker = [
              { id: `tk-${Date.now()}`, text: e.body, hole: null, side: e.dot === t.team_a_color ? "A" : e.dot === t.team_b_color ? "B" : null },
              ...(board.ticker || []),
            ].slice(0, 8);
          }
          notify(t, e).catch((err) => console.error("[notify]", err.message));
        }
      }
      emitBoard(code, board);
    }

    res.json({ accepted, rejected, boards });
  } catch (e) {
    next(e);
  }
});

export default router;
