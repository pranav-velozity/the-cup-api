// ============================================================
//  Groups — the year-round crew. Members are name + phone
//  (both mandatory); accounts resolve lazily by phone key, the
//  same forgiving match the tournament roster uses. The board
//  carries shared rounds, season results and chatter. Season
//  matches live inside a group and settle themselves when both
//  rounds are posted.
// ============================================================

import { Router } from "express";
import { requireAuth, attachClerkUser, primaryPhone } from "../middleware/auth.js";
import { query } from "../db/pool.js";
import { toE164, cleanLoose, phoneKey } from "../lib/phone.js";
import { compareRounds } from "../lib/rounds.js";

const router = Router();
router.use(requireAuth, attachClerkUser);

// My member row in a group (by clerk id, else phone key — then claim it).
async function myMembership(groupId, req) {
  const { rows: byClerk } = await query(
    `SELECT * FROM group_members WHERE group_id=$1 AND clerk_id=$2 LIMIT 1`,
    [groupId, req.userId]);
  if (byClerk.length) return byClerk[0];
  const key = phoneKey(primaryPhone(req.clerkUser));
  if (!key) return null;
  const { rows } = await query(
    `UPDATE group_members SET clerk_id=$3 WHERE group_id=$1 AND phone_key=$2 AND clerk_id IS NULL RETURNING *`,
    [groupId, key, req.userId]);
  return rows[0] || null;
}

// Fill a member's empty slot in open season matches of one group; settle any
// match that now has both rounds. Exported for rounds.js (share-on-post).
export async function resolveSeasonSlots(groupId, memberId, round) {
  if (!round?.scorecard) return []; // cross-course scoring needs a course round
  const { rows: open } = await query(
    `SELECT * FROM season_matches WHERE group_id=$1 AND status='open'
      AND (challenger_member=$2 OR opponent_member=$2)`, [groupId, memberId]);
  const settled = [];
  for (const m of open) {
    const slot = String(m.challenger_member) === String(memberId) ? "round_challenger" : "round_opponent";
    if (m[slot]) continue; // already has my round
    const { rows: up } = await query(
      `UPDATE season_matches SET ${slot}=$2 WHERE id=$1 RETURNING *`, [m.id, round.id]);
    const match = up[0];
    if (match.round_challenger && match.round_opponent) {
      const { rows: rc } = await query(`SELECT * FROM rounds WHERE id=$1`, [match.round_challenger]);
      const { rows: ro } = await query(`SELECT * FROM rounds WHERE id=$1`, [match.round_opponent]);
      if (rc[0]?.scorecard && ro[0]?.scorecard) {
        const result = compareRounds(rc[0], ro[0]);
        await query(
          `UPDATE season_matches SET status='complete', result=$2, completed_at=now() WHERE id=$1`,
          [match.id, JSON.stringify(result)]);
        await query(
          `INSERT INTO group_posts (group_id, kind, season_match_id) VALUES ($1,'season_result',$2)`,
          [groupId, match.id]);
        settled.push({ seasonMatchId: match.id, result });
      }
    }
  }
  return settled;
}

const cleanMember = (m) => {
  const name = String(m?.name || "").trim();
  const rawPhone = String(m?.phone || "").trim();
  const phone = toE164(rawPhone) || cleanLoose(rawPhone);
  const key = phoneKey(rawPhone);
  if (!name || !phone || !key) return null;
  return { name, phone, key };
};

// Create a group: { name, members: [{name, phone}] }. The creator is always
// a member — their row comes from their Clerk-verified phone.
router.post("/", async (req, res, next) => {
  try {
    const name = String(req.body?.name || "").trim();
    if (!name) return res.status(400).json({ error: "Group name required" });
    const myPhone = primaryPhone(req.clerkUser);
    const mine = cleanMember({ name: String(req.body?.myName || "").trim() || "Me", phone: myPhone });
    if (!mine) return res.status(400).json({ error: "Your account has no verified phone number" });

    const extras = (Array.isArray(req.body?.members) ? req.body.members : [])
      .map(cleanMember).filter(Boolean).filter((m) => m.key !== mine.key);

    const { rows: g } = await query(
      `INSERT INTO groups (name, created_by) VALUES ($1,$2) RETURNING *`, [name, req.userId]);
    await query(
      `INSERT INTO group_members (group_id, name, phone, phone_key, clerk_id, added_by)
       VALUES ($1,$2,$3,$4,$5,$5)`,
      [g[0].id, mine.name, mine.phone, mine.key, req.userId]);
    for (const m of extras)
      await query(
        `INSERT INTO group_members (group_id, name, phone, phone_key, added_by)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT (group_id, phone_key) DO NOTHING`,
        [g[0].id, m.name, m.phone, m.key, req.userId]);
    res.status(201).json(g[0]);
  } catch (e) { next(e); }
});

// My groups.
router.get("/", async (req, res, next) => {
  try {
    const key = phoneKey(primaryPhone(req.clerkUser)) || "";
    const { rows } = await query(
      `SELECT g.*, (SELECT count(*)::int FROM group_members m2 WHERE m2.group_id = g.id) AS member_count
         FROM groups g
        WHERE EXISTS (SELECT 1 FROM group_members m WHERE m.group_id = g.id
                        AND (m.clerk_id = $1 OR m.phone_key = $2))
        ORDER BY g.created_at DESC`,
      [req.userId, key]);
    res.json({ groups: rows });
  } catch (e) { next(e); }
});

// Group detail: members, board, seasons, standings.
router.get("/:id", async (req, res, next) => {
  try {
    const me = await myMembership(req.params.id, req);
    if (!me) return res.status(403).json({ error: "Not a member of this group" });
    const { rows: gRows } = await query(`SELECT * FROM groups WHERE id=$1`, [req.params.id]);
    if (!gRows.length) return res.status(404).json({ error: "Group not found" });

    const { rows: members } = await query(
      `SELECT id, name, phone, clerk_id IS NOT NULL AS joined FROM group_members
        WHERE group_id=$1 ORDER BY added_at`, [req.params.id]);
    const { rows: posts } = await query(
      `SELECT gp.id, gp.kind, gp.author_name, gp.body, gp.created_at, gp.season_match_id,
              r.id AS round_id, r.course_name, r.tee_name, r.holes_played, r.gross_total,
              r.vs_par, r.stableford, r.player_name AS round_player
         FROM group_posts gp LEFT JOIN rounds r ON r.id = gp.round_id
        WHERE gp.group_id=$1 ORDER BY gp.created_at DESC LIMIT 50`, [req.params.id]);
    const { rows: seasons } = await query(
      `SELECT sm.*, mc.name AS challenger_name, mo.name AS opponent_name
         FROM season_matches sm
         JOIN group_members mc ON mc.id = sm.challenger_member
         JOIN group_members mo ON mo.id = sm.opponent_member
        WHERE sm.group_id=$1 ORDER BY sm.created_at DESC LIMIT 50`, [req.params.id]);

    // Standings from completed season matches: W-L-T + stableford for/against.
    const table = {};
    for (const m of members) table[m.id] = { memberId: m.id, name: m.name, w: 0, l: 0, t: 0, pts: 0 };
    for (const s of seasons) {
      if (s.status !== "complete" || !s.result) continue;
      const r = s.result;
      const c = table[s.challenger_member], o = table[s.opponent_member];
      if (!c || !o) continue;
      c.pts += r.stablefordChallenger || 0; o.pts += r.stablefordOpponent || 0;
      if (r.winner === "C") { c.w++; o.l++; }
      else if (r.winner === "O") { o.w++; c.l++; }
      else { c.t++; o.t++; }
    }
    const standings = Object.values(table)
      .sort((a, b) => b.w - a.w || b.pts - a.pts)
      .filter((x) => x.w + x.l + x.t > 0 || members.length <= 12);

    res.json({ group: gRows[0], me: { memberId: me.id, name: me.name }, members, posts, seasons, standings });
  } catch (e) { next(e); }
});

// Any member can add members (name + phone mandatory).
router.post("/:id/members", async (req, res, next) => {
  try {
    const me = await myMembership(req.params.id, req);
    if (!me) return res.status(403).json({ error: "Not a member of this group" });
    const m = cleanMember(req.body);
    if (!m) return res.status(400).json({ error: "Name and phone are both required" });
    const { rows } = await query(
      `INSERT INTO group_members (group_id, name, phone, phone_key, added_by)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (group_id, phone_key) DO NOTHING RETURNING *`,
      [req.params.id, m.name, m.phone, m.key, req.userId]);
    res.status(rows.length ? 201 : 200).json(rows[0] || { duplicate: true });
  } catch (e) { next(e); }
});

// Board chatter.
router.post("/:id/posts", async (req, res, next) => {
  try {
    const me = await myMembership(req.params.id, req);
    if (!me) return res.status(403).json({ error: "Not a member of this group" });
    const body = String(req.body?.body || "").trim().slice(0, 500);
    if (!body) return res.status(400).json({ error: "Say something" });
    const { rows } = await query(
      `INSERT INTO group_posts (group_id, kind, author_clerk_id, author_name, body)
       VALUES ($1,'text',$2,$3,$4) RETURNING *`,
      [req.params.id, req.userId, me.name, body]);
    res.status(201).json(rows[0]);
  } catch (e) { next(e); }
});

// Start a season match: { opponentMemberId, windowEnd? (YYYY-MM-DD) }
router.post("/:id/season", async (req, res, next) => {
  try {
    const me = await myMembership(req.params.id, req);
    if (!me) return res.status(403).json({ error: "Not a member of this group" });
    const opp = String(req.body?.opponentMemberId || "");
    if (!opp || opp === String(me.id)) return res.status(400).json({ error: "Pick an opponent" });
    const { rows: oRows } = await query(
      `SELECT * FROM group_members WHERE id=$1 AND group_id=$2`, [opp, req.params.id]);
    if (!oRows.length) return res.status(404).json({ error: "Opponent not in this group" });
    let windowEnd = null;
    if (req.body?.windowEnd) {
      windowEnd = String(req.body.windowEnd).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(windowEnd)) return res.status(400).json({ error: "windowEnd must be YYYY-MM-DD" });
    }
    const { rows } = await query(
      `INSERT INTO season_matches (group_id, challenger_member, opponent_member, window_end, created_by)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [req.params.id, me.id, opp, windowEnd, req.userId]);
    await query(
      `INSERT INTO group_posts (group_id, kind, author_name, season_match_id, body)
       VALUES ($1,'text',$2,$3,$4)`,
      [req.params.id, me.name, rows[0].id,
       `${me.name} challenged ${oRows[0].name}${windowEnd ? ` — rounds due ${windowEnd}` : ""}. Post a course round to this group to play your leg.`]);
    res.status(201).json(rows[0]);
  } catch (e) { next(e); }
});


// ---- season competitions: the group's long game --------------------------
// Standings from rounds posted to the group inside the window. basis is
// stableford (net by construction — handicap is in the points). Modes:
// best_n (top N rounds count) or cumulative (they all do).
async function compStandings(comp) {
  const { rows } = await query(
    `SELECT r.player_clerk_id AS clerk_id, r.player_name, r.stableford, r.posted_at
       FROM group_posts gp JOIN rounds r ON r.id = gp.round_id
      WHERE gp.group_id = $1 AND gp.kind = 'round' AND r.posted_at IS NOT NULL
        AND r.posted_at::date >= $2 AND ($3::date IS NULL OR r.posted_at::date <= $3)
        AND r.stableford IS NOT NULL`,
    [comp.group_id, comp.starts_on, comp.ends_on]);
  const by = {};
  for (const r of rows) {
    const k = r.clerk_id || r.player_name;
    (by[k] ||= { name: r.player_name, scores: [] }).scores.push(Number(r.stableford));
  }
  const mode = comp.scoring?.mode === "cumulative" ? "cumulative" : "best_n";
  const n = Math.min(40, Math.max(1, Math.round(Number(comp.scoring?.n)) || 10));
  return Object.values(by).map((p) => {
    const sorted = [...p.scores].sort((a, b) => b - a);
    const counted = mode === "cumulative" ? sorted : sorted.slice(0, n);
    return { name: p.name, points: counted.reduce((a, b) => a + b, 0),
             rounds: p.scores.length, counted: counted.length };
  }).sort((a, b) => b.points - a.points);
}

router.get("/:id/comps", async (req, res, next) => {
  try {
    const me = await myMembership(req.params.id, req);
    if (!me) return res.status(403).json({ error: "Not a member of this group" });
    const { rows: comps } = await query(
      `SELECT * FROM group_comps WHERE group_id = $1 AND ended_at IS NULL ORDER BY created_at`, [req.params.id]);
    const out = [];
    for (const c of comps) out.push({ ...c, standings: await compStandings(c) });
    res.json(out);
  } catch (e) { next(e); }
});

router.post("/:id/comps", async (req, res, next) => {
  try {
    const me = await myMembership(req.params.id, req);
    if (!me) return res.status(403).json({ error: "Not a member of this group" });
    const { name, scoring, startsOn, endsOn } = req.body || {};
    if (!name || typeof name !== "string") return res.status(400).json({ error: "Give the competition a name" });
    const mode = scoring?.mode === "cumulative" ? "cumulative" : "best_n";
    const cfg = { mode, basis: "stableford" };
    if (mode === "best_n") cfg.n = Math.min(40, Math.max(1, Math.round(Number(scoring?.n)) || 10));
    const { rows } = await query(
      `INSERT INTO group_comps (group_id, name, starts_on, ends_on, scoring, created_by)
       VALUES ($1,$2,COALESCE($3::date, CURRENT_DATE),$4::date,$5,$6) RETURNING *`,
      [req.params.id, name.slice(0, 80), startsOn || null, endsOn || null, JSON.stringify(cfg), req.userId]);
    res.json(rows[0]);
  } catch (e) { next(e); }
});

router.delete("/:id/comps/:compId", async (req, res, next) => {
  try {
    const me = await myMembership(req.params.id, req);
    if (!me) return res.status(403).json({ error: "Not a member of this group" });
    await query(`UPDATE group_comps SET ended_at = now() WHERE id = $1 AND group_id = $2 AND created_by = $3`,
      [req.params.compId, req.params.id, req.userId]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

export default router;
