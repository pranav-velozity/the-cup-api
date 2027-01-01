-- 015: season competitions — a group's long game. No teams, no days:
-- every round a member posts to the group counts, the scoring config
-- decides how. Flexible by design (JSONB), born in conversation.
CREATE TABLE IF NOT EXISTS group_comps (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    group_id    UUID NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    starts_on   DATE NOT NULL DEFAULT CURRENT_DATE,
    ends_on     DATE,
    scoring     JSONB NOT NULL DEFAULT '{"mode":"best_n","n":10,"basis":"stableford"}',
    created_by  TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    ended_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_group_comps ON group_comps (group_id) WHERE ended_at IS NULL;
