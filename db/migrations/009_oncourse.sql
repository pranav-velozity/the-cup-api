-- 009: Drop 3 — course packs, pins, measured moments.

-- One pack per course+tee, fetched once and shared by everyone playing it
-- that day (the cost architecture: ~7¢ per course-day, split by the field).
-- 24h TTL per GolfKit terms; stale rows are refreshed in place and old rows
-- swept opportunistically.
CREATE TABLE IF NOT EXISTS course_packs (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    course_id   TEXT NOT NULL,
    tee_name    TEXT NOT NULL,
    tee_gender  CHAR(1),
    pack        JSONB NOT NULL,
    bytes       INT,
    fetched_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (course_id, tee_name, tee_gender)
);

-- Pin positions: cAddi-owned data, zero API. One pin per course-hole-day,
-- shared by everyone on that course that day; last marker wins.
CREATE TABLE IF NOT EXISTS pins (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    course_id  TEXT NOT NULL,
    hole       INT NOT NULL CHECK (hole BETWEEN 1 AND 18),
    day        DATE NOT NULL DEFAULT current_date,
    pos        TEXT NOT NULL,      -- front-left … back-right (3×3 grid)
    set_by     TEXT,
    set_name   TEXT,
    set_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (course_id, hole, day)
);

-- Measured moments attach to solo rounds too, and carry their evidence.
ALTER TABLE moments
  ADD COLUMN IF NOT EXISTS round_id UUID REFERENCES rounds(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS geo JSONB;
