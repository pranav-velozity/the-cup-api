-- 012: proactive cAddi — every nudge and golfer-initiated ask, logged.
-- The response-rate per trigger per user is the learning loop: triggers a
-- golfer never engages with get muted for them.
CREATE TABLE IF NOT EXISTS caddi_events (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    clerk_id    TEXT NOT NULL,
    round_id    UUID,
    trigger     TEXT NOT NULL,         -- tee_talk | approach | green_arrival | putt_moment | score_react | hazard_touch | player_ask
    hole        INT,
    ctx         JSONB,
    responded   BOOLEAN NOT NULL DEFAULT FALSE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_caddi_events_user ON caddi_events (clerk_id, created_at DESC);
