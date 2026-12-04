-- Routine local-v2 slice 6: promote the transitional localOnly occurrence and
-- runtime-state tables to synced storage. The cloud only stores these rows; it
-- no longer schedules, repairs, materializes or delivers Routine reminders.

CREATE TABLE IF NOT EXISTS "routine_local_occurrences" (
  "id" TEXT NOT NULL,
  "identity_id" TEXT NOT NULL,
  "device_id" TEXT NOT NULL,
  "routine_id" TEXT NOT NULL,
  "occurrence_key" TEXT NOT NULL,
  "scheduled_for" TIMESTAMP(3),
  "source_revision" TEXT,
  "trigger_kind" TEXT NOT NULL,
  "became_due_at" TIMESTAMP(3) NOT NULL,
  "resolution_state" TEXT NOT NULL DEFAULT 'Open',
  "resolved_at" TIMESTAMP(3),
  "resolution_kind" TEXT,
  "resolution_reason" TEXT,
  "schedule_revision" TEXT NOT NULL,
  "authority_epoch" TEXT NOT NULL,
  "origin" TEXT NOT NULL,
  "notification_enqueue_state" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "routine_local_occurrences_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "routine_local_occurrences_business_identity_key"
  ON "routine_local_occurrences"("identity_id", "routine_id", "occurrence_key", "schedule_revision");

CREATE INDEX IF NOT EXISTS "routine_local_occurrences_identity_due_idx"
  ON "routine_local_occurrences"("identity_id", "routine_id", "became_due_at");

CREATE TABLE IF NOT EXISTS "routine_local_runtime_state" (
  "id" TEXT NOT NULL,
  "identity_id" TEXT NOT NULL,
  "device_id" TEXT NOT NULL,
  "routine_id" TEXT NOT NULL,
  "schedule_revision" TEXT NOT NULL,
  "authority_epoch" TEXT NOT NULL,
  "cursor_json" TEXT NOT NULL,
  "accumulated_state_json" TEXT NOT NULL,
  "cutover_marker_json" TEXT NOT NULL,
  "notification_recovery_cursor" TEXT,
  "projection_recovery_cursor" TEXT,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "routine_local_runtime_state_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "routine_local_runtime_state_device_routine_key"
  ON "routine_local_runtime_state"("identity_id", "device_id", "routine_id");
