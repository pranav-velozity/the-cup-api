-- 013: hole-by-hole player stats on solo rounds — penalties and fairway
-- result join gross + putts as per-hole arrays. Fairway is the miss that
-- teaches: hit / left / right.
ALTER TABLE rounds ADD COLUMN IF NOT EXISTS penalties JSONB;
ALTER TABLE rounds ADD COLUMN IF NOT EXISTS fairways  JSONB;
