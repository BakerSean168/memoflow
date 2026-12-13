BEGIN;
ALTER TABLE task_goal_outbox ADD COLUMN IF NOT EXISTS settlement_key TEXT;
ALTER TABLE task_goal_outbox ADD COLUMN IF NOT EXISTS occurred_at_ms BIGINT;
UPDATE task_goal_outbox
SET settlement_key = CASE
      WHEN payload::jsonb ->> 'action' = 'apply'
        THEN (payload::jsonb -> 'source' ->> 'type') || ':' || (payload::jsonb -> 'source' ->> 'id')
      ELSE (payload::jsonb -> 'sources' -> 0 ->> 'type') || ':' || (payload::jsonb -> 'sources' -> 0 ->> 'id')
    END,
    occurred_at_ms = (payload::jsonb ->> 'occurredAt')::bigint
WHERE settlement_key IS NULL OR occurred_at_ms IS NULL;
ALTER TABLE task_goal_outbox ALTER COLUMN settlement_key SET NOT NULL;
ALTER TABLE task_goal_outbox ALTER COLUMN occurred_at_ms SET NOT NULL;
CREATE INDEX IF NOT EXISTS task_goal_outbox_settlement_key_occurred_at_ms_idx
  ON task_goal_outbox (settlement_key, occurred_at_ms);
COMMIT;
