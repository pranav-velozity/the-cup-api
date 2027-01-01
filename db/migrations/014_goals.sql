-- 014: goals — the golfer's contract with cAddi. Outcome dreams decomposed
-- into process targets that map onto stats we already collect.
CREATE TABLE IF NOT EXISTS goals (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    clerk_id    TEXT NOT NULL,
    title       TEXT NOT NULL,              -- their words: "get to a 3 handicap"
    metric      TEXT NOT NULL,              -- handicap|three_putts|doubles|fairways|penalties|putts|custom
    target      NUMERIC,
    direction   TEXT NOT NULL DEFAULT 'under',  -- under | over | reach
    horizon     TEXT,                       -- "Dec 2027", free-form
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    archived_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_goals_user ON goals (clerk_id) WHERE archived_at IS NULL;
