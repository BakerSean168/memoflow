-- Routine response/snooze durations are 64-bit milliseconds. Their product
-- range (snooze menu: up to 525600 minutes = 31536000000 ms) exceeds int4.
ALTER TABLE "routine_interactions"
  ALTER COLUMN "response_latency_ms" TYPE BIGINT USING "response_latency_ms"::BIGINT,
  ALTER COLUMN "snooze_duration_ms" TYPE BIGINT USING "snooze_duration_ms"::BIGINT;
