-- 010: One-shot fresh start before the friends release (requested 2026-12-31).
--
-- Guarded by a marker so it runs EXACTLY ONCE: later deploys see the marker
-- and skip. Wipes all play data; keeps identity & infrastructure:
--   kept: gate_passes, admins, registrations, push_subscriptions, settings
--   wiped: tournaments (+roster/days/matches/results/scores/events),
--          moments, photos (rows; R2 blobs remain, harmless),
--          rounds, groups (+members/posts), season_matches,
--          course_packs, pins, notifications, user_notifications

CREATE TABLE IF NOT EXISTS reset_markers (
    id      TEXT PRIMARY KEY,
    done_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM reset_markers WHERE id = 'fresh-start-2026-12-31') THEN
    TRUNCATE TABLE
      tournaments, roster_entries, tournament_days, matches, hole_results,
      hole_scores, match_events, moments, photos, rounds, groups,
      group_members, group_posts, season_matches, course_packs, pins,
      notifications, user_notifications
      RESTART IDENTITY CASCADE;
    INSERT INTO reset_markers (id) VALUES ('fresh-start-2026-12-31');
  END IF;
END $$;
