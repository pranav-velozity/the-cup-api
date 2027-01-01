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

const router = Router();
router.use(requireAuth);

const KEY = () => process.env.CADDI_LLM_KEY || process.env.ANTHROPIC_API_KEY;
const MODEL = () => process.env.CADDI_MODEL || "claude-haiku-5-5";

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

const NUDGE_GUIDE = {
  tee_talk: "They just opened this hole. One tee call: the number that matters (plays-like over raw), where the trouble is, the shape of the play. On a par 5 say whether it's a go or a lay-up hole.",
  approach: "They're in approach range. One club-decision line: front/behind-the-flag numbers decide it. Don't repeat the distance unless it IS the call.",
  green_arrival: "They just walked onto the green. One orienting line from the green numbers: where the middle is versus the flag, which way it falls.",
  putt_moment: "They've lined up a putt (read is in context). ONE line that builds belief AND lands a smile: the aim and pace as if you've seen this putt drop a hundred times. Confidence first, wit second, never doubt.",
  score_react: "They just posted the score in context. React in one line. Birdie or better: let them enjoy it. Three putts or worse: gentle needle, then move on. Never coaching here.",
  hazard_touch: "They tapped a hazard on the map (name and carry in context) — they're worried about it. One line: carry it or avoid it, and the club thought that settles it.",
};

// Proactive cAddi: the app detected a moment; say one short line and log it.
router.post("/nudge", async (req, res, next) => {
  try {
    if (!KEY()) return res.status(503).json({ error: "cAddi's brain isn't configured" });
    const { trigger, context, persona: p, roundId, hole } = req.body || {};
    const guide = NUDGE_GUIDE[trigger];
    if (!guide) return res.status(400).json({ error: "unknown trigger" });
    const persona = p === "classic" ? "classic" : "needle";
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": KEY(), "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model: MODEL(), max_tokens: 120,
        system: `${PERSONA[persona]}\n\nThis is a PROACTIVE moment — the player did not ask. ${guide} HARD LIMIT: one line, at most 20 words, no questions.\n\nLive context from the app (JSON): ${JSON.stringify(context || {})}`,
        messages: [{ role: "user", content: "(the moment just happened — your one line)" }],
      }),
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

    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": KEY(),
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: MODEL(),
        max_tokens: 160,
        system: `${PERSONA[persona]}\n\nLive context from the app (JSON): ${context || "none provided"}`,
        messages,
      }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      console.error("[caddi] upstream", r.status, JSON.stringify(body).slice(0, 300));
      return res.status(502).json({ error: "cAddi lost its train of thought — try again" });
    }
    const reply = (body.content || []).filter((b) => b.type === "text").map((b) => b.text).join("").trim();
    const usage = body.usage || {};
    console.log(`[caddi] user=${req.userId} persona=${persona} in=${usage.input_tokens ?? "?"} out=${usage.output_tokens ?? "?"}`);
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

    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": KEY(), "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: MODEL(), max_tokens: 220, system: INTENT_PROMPT,
        messages: [{ role: "user", content: text }],
      }),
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

const ACTIONS = ["create_tournament", "quick_round", "join", "watch", "open_groups", "none"];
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
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": KEY(), "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: MODEL(), max_tokens: 380, system: CONVERSE_PROMPT(persona, draft), messages }),
    });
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
