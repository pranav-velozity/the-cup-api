-- 008: Drop 2 — solo rounds, groups, season matches.
--
-- A round is the atomic unit of year-round play: one player, one course
-- snapshot, 18 gross slots. Season matches compare two posted rounds
-- (possibly from different courses) via Stableford — the cross-course
-- currency — plus hole-by-hole net-vs-par as detail.

CREATE TABLE IF NOT EXISTS rounds (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    player_clerk_id TEXT NOT NULL,
    player_name     TEXT,
    course_id       TEXT,
    course_name     TEXT,
    tee_name        TEXT,
    tee_gender      CHAR(1),
    scorecard       JSONB,              -- same snapshot shape as tournament_days
    handicap_index  NUMERIC(4,1),
    holes           JSONB NOT NULL DEFAULT '[]'::jsonb,  -- [18] gross or null
    gross_total     INT,
    vs_par          INT,
    net_total       INT,
    stableford      INT,
    holes_played    INT NOT NULL DEFAULT 0,
    started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    posted_at       TIMESTAMPTZ,        -- set when the round is finished/posted
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_rounds_player ON rounds (player_clerk_id, started_at DESC);

CREATE TABLE IF NOT EXISTS groups (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name        TEXT NOT NULL,
    created_by  TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Members carry name + phone (both mandatory); accounts resolve lazily by
-- phone key, exactly like tournament rosters.
CREATE TABLE IF NOT EXISTS group_members (
    id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    group_id  UUID NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    name      TEXT NOT NULL,
    phone     TEXT NOT NULL,
    phone_key TEXT NOT NULL,
    clerk_id  TEXT,
    added_by  TEXT,
    added_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (group_id, phone_key)
);
CREATE INDEX IF NOT EXISTS idx_group_members_key ON group_members (phone_key);
CREATE INDEX IF NOT EXISTS idx_group_members_clerk ON group_members (clerk_id);

CREATE TABLE IF NOT EXISTS group_posts (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    group_id        UUID NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    kind            TEXT NOT NULL CHECK (kind IN ('round','season_result','text')),
    author_clerk_id TEXT,
    author_name     TEXT,
    round_id        UUID REFERENCES rounds(id) ON DELETE CASCADE,
    season_match_id UUID,
    body            TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_group_posts ON group_posts (group_id, created_at DESC);

CREATE TABLE IF NOT EXISTS season_matches (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    group_id          UUID NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    challenger_member UUID NOT NULL REFERENCES group_members(id) ON DELETE CASCADE,
    opponent_member   UUID NOT NULL REFERENCES group_members(id) ON DELETE CASCADE,
    window_end        DATE,
    status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','complete','expired')),
    round_challenger  UUID REFERENCES rounds(id) ON DELETE SET NULL,
    round_opponent    UUID REFERENCES rounds(id) ON DELETE SET NULL,
    result            JSONB,
    created_by        TEXT,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_season_group ON season_matches (group_id, created_at DESC);
