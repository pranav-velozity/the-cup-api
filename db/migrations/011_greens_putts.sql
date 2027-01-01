-- 011: Drop 8 — green packs + putts.

-- One lidar green per course-hole, tee-independent, fetched lazily the first
-- time anyone walks onto it that day and shared by the whole field (24h TTL,
-- GolfKit terms). ~2c per green per day, field-wide.
CREATE TABLE IF NOT EXISTS green_packs (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    course_id   TEXT NOT NULL,
    hole        INT  NOT NULL CHECK (hole BETWEEN 1 AND 18),
    data        JSONB NOT NULL,
    fetched_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (course_id, hole)
);

-- Putts per hole: solo rounds keep a parallel array; tournament gross rows
-- get a column. Powers GIR, putting stats and the automatic snake.
ALTER TABLE rounds      ADD COLUMN IF NOT EXISTS putts JSONB;  -- [18] ints or null
ALTER TABLE hole_scores ADD COLUMN IF NOT EXISTS putts INT CHECK (putts BETWEEN 0 AND 10);
