-- 007: Drop 1 foundation — course snapshots, handicaps, gross scores, moments.
--
-- Course data comes from GolfKit at SETUP time only (never in the scoring hot
-- path). The scorecard snapshot on a day is a 24h cache under GolfKit terms:
-- lib/courses.js refreshes it server-side when stale, until the app is
-- registered for Requested-Course retention (terms §5.6).

ALTER TABLE tournament_days
  ADD COLUMN IF NOT EXISTS course_id   TEXT,
  ADD COLUMN IF NOT EXISTS course_name TEXT,
  ADD COLUMN IF NOT EXISTS tee_name    TEXT,
  ADD COLUMN IF NOT EXISTS tee_gender  CHAR(1),
  ADD COLUMN IF NOT EXISTS scorecard   JSONB,         -- { par[18], yards[18], si[18], totals, rating, slope, fetchedAt }
  ADD COLUMN IF NOT EXISTS net         BOOLEAN NOT NULL DEFAULT false;  -- apply handicaps to gross-derived results

ALTER TABLE roster_entries
  ADD COLUMN IF NOT EXISTS handicap_index NUMERIC(4,1);  -- WHS index; allocation is computed locally per day

-- Per-player gross strokes (parallel to hole_results, which stays the
-- offline-safe match-result target). Same LWW idempotent-upsert pattern.
CREATE TABLE IF NOT EXISTS hole_scores (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    match_id        UUID NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
    roster_entry_id UUID NOT NULL REFERENCES roster_entries(id) ON DELETE CASCADE,
    hole            INT  NOT NULL CHECK (hole BETWEEN 1 AND 18),
    gross           INT  CHECK (gross BETWEEN 1 AND 20),   -- null = cleared
    client_ts       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_by      TEXT,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (match_id, roster_entry_id, hole)
);
CREATE INDEX IF NOT EXISTS idx_hole_scores_match ON hole_scores (match_id);

-- Moments: birdies/eagles derived from gross (auto), honor-system calls
-- (chip-in / sandy / snake), and later GPS-measured records. TOTO-owned data.
CREATE TABLE IF NOT EXISTS moments (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tournament_id   UUID REFERENCES tournaments(id) ON DELETE CASCADE,
    match_id        UUID REFERENCES matches(id) ON DELETE SET NULL,
    roster_entry_id UUID REFERENCES roster_entries(id) ON DELETE SET NULL,
    player_name     TEXT,
    hole            INT CHECK (hole BETWEEN 1 AND 18),
    kind            TEXT NOT NULL CHECK (kind IN
                    ('birdie','eagle','albatross','ace','chip_in','sandy','snake','long_drive','closest_pin')),
    source          TEXT NOT NULL DEFAULT 'auto' CHECK (source IN ('auto','honor','measured')),
    value           NUMERIC,            -- yards / feet for measured kinds
    unit            TEXT,
    created_by      TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_moments_tournament ON moments (tournament_id, created_at DESC);
-- One auto moment per player-hole-kind; honor calls may repeat across holes
-- but not duplicate on the same hole either.
CREATE UNIQUE INDEX IF NOT EXISTS uq_moments_player_hole_kind
  ON moments (match_id, roster_entry_id, hole, kind) WHERE match_id IS NOT NULL AND roster_entry_id IS NOT NULL;
