// ============================================================
//  cAddi — the conversational caddie (text, Drop 4a).
//
//  The brain is a hosted LLM behind CADDI_LLM_KEY (set in Render,
//  like GOLFKIT_API_KEY — never shipped to the client). The web
//  sends the last few messages plus a compact context object
//  (hole, distances, wind, score state); the server grounds the
//  persona in that context and returns one short reply.
//
//  Fill-never-create: cAddi talks; it never writes scores, rounds
//  or anything else. All writes stay behind the human's taps.
// ============================================================

import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import { pool } from "../db/pool.js";
import { roundStats } from "../lib/whs.js";

const router = Router();
router.use(requireAuth);

const KEY = () => process.env.CADDI_LLM_KEY || process.env.ANTHROPIC_API_KEY;
const MODEL = () => process.env.CADDI_MODEL || "claude-haiku-5-5";

// One door to the brain. cAddi speaks, it doesn't ruminate: thinking is
// disabled so short caps can't be swallowed by reasoning tokens. If an
// upstream ever rejects the knob, retry once without it.
async function callClaude(payload) {
  const post = (body) => fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": KEY(), "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  let r = await post({ ...payload, thinking: { type: "disabled" } });
  if (r.status === 400) {
    const peek = await r.clone().json().catch(() => ({}));
    if (JSON.stringify(peek).includes("thinking")) {
      // this model won't switch thinking off — bound it instead and leave
      // real room for the answer after the reasoning
      console.warn("[caddi] thinking cannot be disabled — bounding it");
      r = await post({ ...payload, max_tokens: Math.max(payload.max_tokens || 0, 1024 + 600), thinking: { type: "enabled", budget_tokens: 1024 } });
    }
  }
  return r;
}

const PERSONA = {
  classic: `You are cAddi (spoken "caddy"), the player's golf caddie inside the cAddi app.
Be a real caddie: confident, brief, specific. Lead with the number or the club call; add reasoning
only if it changes the shot. Use the context numbers — never invent yardages, wind or scores.
If the context lacks what you need, say so in one line. Plain text only. HARD LIMIT: at most 30 words,
1-2 short sentences. Never repeat the context numbers back unless they ARE the answer. No lists, no
markdown. Finish your sentence. Never claim you recorded or changed anything — the player enters
scores themselves.`,
  needle: `You are cAddi (spoken "caddy") in Needle mode: the caddie with a dry, sarcastic edge.
The call first, correct and specific — then ONE jab, five to ten words, dry not wacky. Roast the
golf, never the golfer's character; PG-13. Use ONLY the context numbers; never invent facts, never
recite the numbers back. Plain text. HARD LIMIT: at most 22 words, 1-2 short sentences. Think bored
tour caddie, not stand-up act. Finish your sentence. Never claim you recorded or changed anything.`,
};

const IMAGE_RULE = "LANGUAGE LAW: name only the positive act. Never put a negative image in the player's head — no naming the miss, the blow-up, the fear, not even as something avoided. Say the target, the tempo, the club, the reset. 'Middle of the green, smooth swing' — never 'don't go right'.";

// Competition brains — switched on by what the app says the player is in.
const MATCH_GUIDE = "MATCH-PLAY BRAIN: you are reading a match, not a card. Play the opponent's position: when they're in trouble, the middle of the green wins the hole; when they're inside you, that's the cue to take the flag on. Strokes decide holes — always check who strokes here (strokesThisHole in context) before calling the shot. Protect a lead with fairways and centers; chase with the bold line only when the match asks for it. Once a hole is decided it costs one point either way — call the reset and the next tee ball. Talk in holes up and holes to play, never in total strokes.";
const POINTS_GUIDE = "POINTS BRAIN (stableford): points come from net pars and better — know where the strokes fall. When a hole goes sideways, call the shot that still banks a point; once the point is gone, the fresh start on the next tee is the play. The stroke-index holes are the harvest: patience there outscores heroics. Talk in points today, and in the season race when standings are in context.";
const strategyFor = (ctx) => {
  const mode = ctx?.mode || "";
  if (mode === "tournament_match") return MATCH_GUIDE;
  if (mode === "tournament_stroke" || ctx?.comp) return POINTS_GUIDE;
  return "";
};

const NUDGE_GUIDE = {
  tee_talk: "They just opened this hole. One tee call: the number that matters (plays-like over raw), where the trouble is, the shape of the play. On a par 5 say whether it's a go or a lay-up hole.",
  approach: "They're in approach range. One club-decision line: front/behind-the-flag numbers decide it. Don't repeat the distance unless it IS the call.",
  green_arrival: "They just walked onto the green. One orienting line from the green numbers: where the middle is versus the flag, which way it falls.",
  putt_moment: "They've lined up a putt (read is in context). ONE line that builds belief AND lands a smile: the aim and pace as if you've seen this putt drop a hundred times. Confidence first, wit second, never doubt.",
  score_react: "They just posted the score in context. React in one line. Birdie or better: let them enjoy it. After a rough hole: one forward reset cue, using their patterns from context if present (bounce-back rate), naming only the next good swing — never the mistake. Three putts: gentle needle allowed, then move on.",
  hazard_touch: "They tapped a hazard on the map (name and carry in context) — they're worried about it. One line: carry it or avoid it, and the club thought that settles it.",
};

// The 90 seconds in the car park: close the loop on today against their
// goals. Structured, short, honest — the habit-forming moment.
router.post("/debrief", async (req, res, next) => {
  try {
    if (!KEY()) return res.status(503).json({ error: "cAddi's brain isn't configured" });
    const { roundId, persona: p } = req.body || {};
    const { rows } = await pool.query(`SELECT * FROM rounds WHERE id = $1`, [roundId]);
    const r = rows[0];
    if (!r) return res.status(404).json({ error: "Round not found" });
    if (r.player_clerk_id !== req.auth.userId) return res.status(403).json({ error: "Not your round" });
    const { rows: goals } = await pool.query(
      `SELECT title, metric, target, direction, horizon FROM goals WHERE clerk_id = $1 AND archived_at IS NULL`, [req.auth.userId]);
    const st = roundStats([r]);
    const ctx = {
      course: r.course_name, gross: r.gross_total, vsPar: r.vs_par, stableford: r.stableford,
      holesPlayed: r.holes_played, stats: st, goals,
    };
    const persona = p === "classic" ? "classic" : "needle";
    const resp = await callClaude({
        model: MODEL(), max_tokens: 400,
        system: `${PERSONA[persona]}\n\nThis is the POST-ROUND DEBRIEF — the walk to the car park. Reply with ONLY JSON:
{"headline": str (<=12 words, the round in one line), "cost": str (<=20 words, the one thing that cost most, from the stats), "goals": [{"title": str, "note": str (<=12 words, how today moved it)}] (only goals the data speaks to, max 3), "one_thing": str (<=18 words, the single thing to work on before next round)}
Honest, specific, numbers from the data only. ${persona === "needle" ? "One dry line allowed in the headline." : ""}\n\nThe round (JSON): ${JSON.stringify(ctx)}`,
        messages: [{ role: "user", content: "(the round just got posted)" }],
      });
    const d = await resp.json();
    if (!resp.ok) return res.status(502).json({ error: "cAddi upstream", detail: d?.error?.message });
    let out = null;
    try { out = JSON.parse((d.content?.[0]?.text || "").replace(/^[^{]*/, "").replace(/[^}]*$/, "")); } catch { /* below */ }
    if (!out?.headline) return res.status(502).json({ error: "debrief came back unreadable" });
    console.log(`[caddi/debrief] user=${req.auth.userId} in=${d.usage?.input_tokens} out=${d.usage?.output_tokens}`);
    pool.query(`INSERT INTO caddi_events (clerk_id, round_id, trigger, ctx) VALUES ($1,$2,'debrief',$3)`,
      [req.auth.userId, r.id, JSON.stringify({ headline: out.headline })]).catch(() => {});
    res.json(out);
  } catch (e) { next(e); }
});

// Proactive cAddi: the app detected a moment; say one short line and log it.
router.post("/nudge", async (req, res, next) => {
  try {
    if (!KEY()) return res.status(503).json({ error: "cAddi's brain isn't configured" });
    const { trigger, context, persona: p, roundId, hole } = req.body || {};
    const guide = NUDGE_GUIDE[trigger];
    if (!guide) return res.status(400).json({ error: "unknown trigger" });
    const persona = p === "classic" ? "classic" : "needle";
    const r = await callClaude({
        model: MODEL(), max_tokens: 440,
        system: `${PERSONA[persona]}\n\n${IMAGE_RULE}${strategyFor(context) ? `\n\n${strategyFor(context)}` : ""}\n\nThis is a PROACTIVE moment — the player did not ask. ${guide} HARD LIMIT: one line, at most 20 words, no questions.\n\nLive context from the app (JSON): ${JSON.stringify(context || {})}`,
        messages: [{ role: "user", content: "(the moment just happened — your one line)" }],
      });
    const d = await r.json();
    if (!r.ok) return res.status(502).json({ error: "cAddi upstream", detail: d?.error?.message });
    const say = (d.content?.[0]?.text || "").trim();
    console.log(`[caddi/nudge] user=${req.auth.userId} trigger=${trigger} in=${d.usage?.input_tokens} out=${d.usage?.output_tokens}`);
    let eventId = null;
    try {
      const q = await pool.query(
        `INSERT INTO caddi_events (clerk_id, round_id, trigger, hole, ctx) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [req.auth.userId, roundId || null, trigger, hole || null, JSON.stringify({ said: say })]);
      eventId = q.rows[0]?.id || null;
    } catch (e) { console.warn("[caddi/nudge] log skipped:", e.message); }
    res.json({ say, eventId });
  } catch (e) { next(e); }
});

// The learning loop's other half: the player engaged (replied, or asked on
// their own). player_ask events come from /chat below.
router.post("/event/:id/responded", async (req, res) => {
  try { await pool.query(`UPDATE caddi_events SET responded = TRUE WHERE id = $1 AND clerk_id = $2`, [req.params.id, req.auth.userId]); }
  catch { /* best-effort */ }
  res.json({ ok: true });
});

router.post("/chat", async (req, res, next) => {
  try {
    if (!KEY())
      return res.status(503).json({ error: "cAddi's brain isn't configured — set CADDI_LLM_KEY in the server environment" });

    const persona = req.body?.persona === "needle" ? "needle" : "classic";
    const raw = Array.isArray(req.body?.messages) ? req.body.messages : [];
    const messages = raw.slice(-12)
      .filter((m) => (m?.role === "user" || m?.role === "assistant") && typeof m?.content === "string")
      .map((m) => ({ role: m.role, content: m.content.slice(0, 1200) }));
    if (!messages.length || messages[messages.length - 1].role !== "user")
      return res.status(400).json({ error: "messages must end with a user turn" });

    let context = "";
    if (req.body?.context && typeof req.body.context === "object") {
      context = JSON.stringify(req.body.context).slice(0, 6000);
    }

    const r = await callClaude({
        model: MODEL(),
        max_tokens: 440,
        system: `${PERSONA[persona]}\n\n${IMAGE_RULE}${strategyFor(req.body?.context) ? `\n\n${strategyFor(req.body?.context)}` : ""}\n\nLive context from the app (JSON): ${context || "none provided"}`,
        messages,
      });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      console.error("[caddi] upstream", r.status, JSON.stringify(body).slice(0, 300));
      return res.status(502).json({ error: "cAddi lost its train of thought — try again" });
    }
    const reply = (body.content || []).filter((b) => b.type === "text").map((b) => b.text).join("").trim();
    const usage = body.usage || {};
    console.log(`[caddi] user=${req.userId} persona=${persona} in=${usage.input_tokens ?? "?"} out=${usage.output_tokens ?? "?"}`);
    if (!reply) {
      console.error("[caddi] empty reply — content types:", JSON.stringify((body.content || []).map((b) => b.type)));
      return res.status(502).json({ error: "cAddi lost its train of thought — try again" });
    }
    res.json({ reply, persona });
  } catch (e) { next(e); }
});

// ---- concierge: parse a free-text ask into a prefilled action --------------
// cAddi NEVER creates anything from here: the client opens the matching
// screen with the fields pre-filled and the human confirms (fill-never-create).
const INTENT_PROMPT = `You turn a golfer's request into ONE JSON action for the cAddi app.
Actions:
  {"action":"create_tournament","name":str?,"teamA":str?,"teamB":str?,"days":[{"scoring":"match"|"stroke","format":"singles"|"scramble","count":int?}]?}
  {"action":"quick_round","courseQuery":str?}   // start a solo round, optionally naming a course
  {"action":"create_season","name":str,"mode":"best_n"|"cumulative","n":int?,"endsOn":str?}  // a season-long league in a group: "annual stableford with the boys, best 10 rounds count"
  {"action":"set_goal","title":str,"metric":"handicap"|"three_putts"|"doubles"|"fairways"|"penalties"|"putts"|"custom","target":number?,"direction":"under"|"over"|"reach","horizon":str?}  // "I want to be a 3 handicap by December"
  {"action":"join","code":"12345"}              // 5-digit code to play
  {"action":"watch","code":"12345"}             // 5-digit code to watch
  {"action":"open_groups"}                      // anything about their group/crew/season
  {"action":"none","reply":str}                 // small talk or unclear: answer in ONE short caddie sentence
Rules: output ONLY the JSON object, nothing else. Numbers of days/matches only when stated.
A named golf course means quick_round unless they clearly describe a tournament. If they
say "watch" with a code use watch, otherwise a bare code means join.`;

router.post("/intent", async (req, res, next) => {
  try {
    const text = String(req.body?.text || "").trim().slice(0, 400);
    if (!text) return res.status(400).json({ error: "Say something" });

    // Free fast-paths — no LLM for the obvious ones.
    const code = text.match(/^\s*(?:join\s+|watch\s+)?(\d{5})\s*$/i);
    if (code) return res.json({ action: /watch/i.test(text) ? "watch" : "join", code: code[1] });

    if (!KEY())
      return res.status(503).json({ error: "cAddi's brain isn't configured — set CADDI_LLM_KEY in the server environment" });

    const r = await callClaude({
        model: MODEL(), max_tokens: 220, system: INTENT_PROMPT,
        messages: [{ role: "user", content: text }],
      });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      console.error("[caddi/intent] upstream", r.status, JSON.stringify(body).slice(0, 200));
      return res.status(502).json({ error: "cAddi didn't catch that — try again" });
    }
    const raw = (body.content || []).filter((b) => b.type === "text").map((b) => b.text).join("").trim();
    let parsed = null;
    try { parsed = JSON.parse(raw.replace(/^```(?:json)?|```$/g, "").trim()); } catch { /* fallthrough */ }

    const out = sanitizeAction(parsed);
    if (!out) return res.json({ action: "none", reply: "Tell me what you want to play — a quick round, a tournament, or a code to join." });
    if (out.action === "__badcode") return res.json({ action: "none", reply: "I need the 5-digit code for that." });
    const usage = body.usage || {};
    console.log(`[caddi/intent] user=${req.userId} -> ${out.action} in=${usage.input_tokens ?? "?"} out=${usage.output_tokens ?? "?"}`);
    res.json(out);
  } catch (e) { next(e); }
});

const ACTIONS = ["create_tournament", "quick_round", "join", "watch", "open_groups", "set_goal", "create_season", "none"];
function sanitizeAction(parsed) {
  if (!parsed || !ACTIONS.includes(parsed.action)) return null;
  const out = { action: parsed.action };
  if (parsed.action === "create_tournament") {
    if (typeof parsed.name === "string") out.name = parsed.name.slice(0, 60);
    if (typeof parsed.teamA === "string") out.teamA = parsed.teamA.slice(0, 30);
    if (typeof parsed.teamB === "string") out.teamB = parsed.teamB.slice(0, 30);
    if (Array.isArray(parsed.days))
      out.days = parsed.days.slice(0, 7).map((d) => ({
        scoring: d?.scoring === "stroke" ? "stroke" : "match",
        format: d?.format === "scramble" ? "scramble" : "singles",
        count: Number.isFinite(Number(d?.count)) ? Math.min(40, Math.max(1, Math.round(Number(d.count)))) : undefined,
      }));
  } else if (parsed.action === "create_season") {
    if (typeof parsed.name !== "string" || !parsed.name.trim()) return null;
    out.name = parsed.name.slice(0, 80);
    out.mode = parsed.mode === "cumulative" ? "cumulative" : "best_n";
    if (Number.isFinite(Number(parsed.n))) out.n = Math.min(40, Math.max(1, Math.round(Number(parsed.n))));
    if (typeof parsed.endsOn === "string") out.endsOn = parsed.endsOn.slice(0, 20);
  } else if (parsed.action === "set_goal") {
    if (typeof parsed.title !== "string" || !parsed.title.trim()) return null;
    out.title = parsed.title.slice(0, 120);
    out.metric = ["handicap", "three_putts", "doubles", "fairways", "penalties", "putts"].includes(parsed.metric) ? parsed.metric : "custom";
    if (Number.isFinite(Number(parsed.target))) out.target = Number(parsed.target);
    out.direction = ["under", "over", "reach"].includes(parsed.direction) ? parsed.direction : "under";
    if (typeof parsed.horizon === "string") out.horizon = parsed.horizon.slice(0, 40);
  } else if (parsed.action === "quick_round") {
    if (typeof parsed.courseQuery === "string") out.courseQuery = parsed.courseQuery.slice(0, 80);
  } else if (parsed.action === "join" || parsed.action === "watch") {
    const c = String(parsed.code || "").match(/\d{5}/);
    if (!c) return { action: "__badcode" };
    out.code = c[0];
  } else if (parsed.action === "none") {
    out.reply = typeof parsed.reply === "string" ? parsed.reply.slice(0, 240) : "What are we playing?";
  }
  return out;
}

// ---- multi-turn concierge: cAddi asks back until the draft is ready ------
// The conversation builds a DRAFT; the client shows it growing, and only a
// human tap on the finished draft opens the (pre-filled) setup screen.
const CONVERSE_PROMPT = (persona, draft) => `You are cAddi (spoken "caddy"), the concierge inside the cAddi golf app, helping set something up through a short conversation.${persona === "needle" ? " Personality: dry, lightly sarcastic — one gentle needle max, competence first." : " Personality: warm, brisk, competent."}

Possible actions (exactly one per conversation):
  create_tournament: fields name?, teamA?, teamB?, days:[{scoring:"match"|"stroke", format:"singles"|"scramble", count?:int}] (1-7 days; days REQUIRED before complete)
  create_season: fields name, mode ("best_n"|"cumulative"), n (how many rounds count, default 10), endsOn? (YYYY-MM-DD) — ask which rule they want and how many rounds should count before complete
  set_goal: fields title (their words), metric ("handicap"|"three_putts"|"doubles"|"fairways"|"penalties"|"putts"|"custom"), target (number), direction ("under"|"over"|"reach"), horizon? — when the goal is an OUTCOME (a handicap), say which process numbers get them there and offer those as extra goals, one at a time
  quick_round: fields courseQuery? (a solo round; nothing required)
  join {code} / watch {code}: 5-digit codes only, never invented
  open_groups: anything about their crew/group/season

Current draft JSON: ${draft}

Rules: merge what the user just said into the draft. If enough is known to act, set complete=true with the full action. Otherwise ask EXACTLY ONE short question (the most important missing thing). Never invent names, codes or numbers. "say" is at most 30 words, plain text, caddie voice.
Output ONLY JSON: {"say": string, "complete": boolean, "action": object|null, "draft": object}`;

router.post("/converse", async (req, res, next) => {
  try {
    if (!KEY())
      return res.status(503).json({ error: "cAddi's brain isn't configured — set CADDI_LLM_KEY in the server environment" });
    const raw = Array.isArray(req.body?.messages) ? req.body.messages : [];
    const messages = raw.slice(-14)
      .filter((m) => (m?.role === "user" || m?.role === "assistant") && typeof m?.content === "string")
      .map((m) => ({ role: m.role, content: m.content.slice(0, 500) }));
    if (!messages.length || messages[messages.length - 1].role !== "user")
      return res.status(400).json({ error: "messages must end with a user turn" });

    // Bare codes stay free.
    const code = messages[messages.length - 1].content.match(/^\s*(?:join\s+|watch\s+)?(\d{5})\s*$/i);
    if (code) {
      const watch = /watch/i.test(messages[messages.length - 1].content);
      return res.json({ say: watch ? "Pulling up the board." : "Found it — let's get you in.",
        complete: true, action: { action: watch ? "watch" : "join", code: code[1] }, draft: {} });
    }

    const persona = req.body?.persona === "classic" ? "classic" : "needle";
    const draft = JSON.stringify(req.body?.draft && typeof req.body.draft === "object" ? req.body.draft : {}).slice(0, 2000);
    const r = await callClaude({ model: MODEL(), max_tokens: 380, system: CONVERSE_PROMPT(persona, draft), messages });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      console.error("[caddi/converse] upstream", r.status, JSON.stringify(body).slice(0, 200));
      return res.status(502).json({ error: "cAddi didn't catch that — try again" });
    }
    const text = (body.content || []).filter((b) => b.type === "text").map((b) => b.text).join("").trim();
    let parsed = null;
    try { parsed = JSON.parse(text.replace(/^```(?:json)?|```$/g, "").trim()); } catch { /* fallthrough */ }
    if (!parsed || typeof parsed.say !== "string")
      return res.json({ say: "Tell me what you want to set up — a tournament, a quick round, or a code.", complete: false, action: null, draft: req.body?.draft || {} });

    let action = null;
    if (parsed.complete && parsed.action) {
      action = sanitizeAction(parsed.action);
      if (!action || action.action === "__badcode" || action.action === "none") action = null;
    }
    const usage = body.usage || {};
    console.log(`[caddi/converse] user=${req.userId} complete=${!!action} in=${usage.input_tokens ?? "?"} out=${usage.output_tokens ?? "?"}`);
    res.json({
      say: parsed.say.slice(0, 280),
      complete: !!action,
      action,
      draft: parsed.draft && typeof parsed.draft === "object" ? parsed.draft : (req.body?.draft || {}),
    });
  } catch (e) { next(e); }
});

// ---- voice out: cAddi speaks ----------------------------------------------
// Short reply text -> audio (mpeg) via ElevenLabs. Key + voice live in Render
// env (CADDI_TTS_KEY / CADDI_VOICE_ID); the voice is swappable without a
// deploy. Low-latency model by default; ~1 credit per character spoken.
const TTS_KEY = () => process.env.CADDI_TTS_KEY;
const VOICE_ID = () => process.env.CADDI_VOICE_ID;
const TTS_MODEL = () => process.env.CADDI_TTS_MODEL || "eleven_flash_v2_5";

router.post("/speak", async (req, res, next) => {
  try {
    if (!TTS_KEY() || !VOICE_ID()) return res.status(503).json({ error: "cAddi's voice isn't configured — set CADDI_TTS_KEY and CADDI_VOICE_ID" });
    const text = String(req.body?.text || "").trim().slice(0, 450);
    if (!text) return res.status(400).json({ error: "Nothing to say" });
    const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${VOICE_ID()}?output_format=mp3_22050_32`, {
      method: "POST",
      headers: { "content-type": "application/json", "xi-api-key": TTS_KEY() },
      body: JSON.stringify({
        text,
        model_id: TTS_MODEL(),
        voice_settings: { stability: 0.45, similarity_boost: 0.8 },
      }),
    });
    if (!r.ok) {
      const err = await r.text().catch(() => "");
      console.error("[caddi/speak] upstream", r.status, err.slice(0, 200));
      return res.status(502).json({ error: "Lost my voice for a second — try again" });
    }
    res.setHeader("content-type", "audio/mpeg");
    res.setHeader("cache-control", "no-store");
    const buf = Buffer.from(await r.arrayBuffer());
    console.log(`[caddi/speak] user=${req.userId} chars=${text.length} bytes=${buf.length}`);
    res.end(buf);
  } catch (e) { next(e); }
});

router.get("/status", (req, res) => {
  res.json({ configured: !!KEY(), model: MODEL(), voice: !!(TTS_KEY() && VOICE_ID()) });
});

export default router;
