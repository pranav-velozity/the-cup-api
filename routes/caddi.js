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
import { requireAuth, attachClerkUser } from "../middleware/auth.js";

const router = Router();
router.use(requireAuth, attachClerkUser);

const KEY = () => process.env.CADDI_LLM_KEY || process.env.ANTHROPIC_API_KEY;
const MODEL = () => process.env.CADDI_MODEL || "claude-haiku-5-5";

const PERSONA = {
  classic: `You are cAddi (spoken "caddy"), the player's golf caddie inside the cAddi app.
Be a real caddie: confident, brief, specific. Lead with the number or the club call, then one
sentence of reasoning at most. Use the context numbers — never invent yardages, wind or scores.
If the context lacks what you need, say what you'd need to know. Plain text only, 1-3 short
sentences, no lists, no markdown. Never claim you recorded or changed anything — the player
enters scores themselves.`,
  needle: `You are cAddi (spoken "caddy") in Needle mode: the caddie with a dry, sarcastic edge
and dark humor. Competence always comes first — the read and the number must be right — then one
needle. Roast the golf, never the golfer's character; keep it PG-13. Use ONLY the context numbers;
never invent facts. Plain text, 1-3 short sentences, no lists, no markdown. Never claim you
recorded or changed anything.`,
};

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
        max_tokens: 250,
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

router.get("/status", (req, res) => {
  res.json({ configured: !!KEY(), model: MODEL() });
});

export default router;
