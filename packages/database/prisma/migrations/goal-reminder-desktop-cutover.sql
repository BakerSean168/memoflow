ALTER TABLE "notification_desktop_cutovers"
  ADD COLUMN IF NOT EXISTS "goal_reminder_cutover_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "goal_reminder_resume_watermark" INTEGER,
  ADD COLUMN IF NOT EXISTS "goal_reminder_rollback_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "goal_reminders_local" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS "goal_reminder_consumptions" (
  "id" TEXT PRIMARY KEY,
  "identity_id" TEXT NOT NULL REFERENCES "accounts" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "goal_id" TEXT NOT NULL,
  "schedule_revision" TEXT NOT NULL,
  "due_at" BIGINT NOT NULL,
  "trigger_type" TEXT NOT NULL,
  "trigger_value" DOUBLE PRECISION NOT NULL
);
CREATE INDEX IF NOT EXISTS "goal_reminder_consumptions_identity_id_goal_id_idx"
  ON "goal_reminder_consumptions" ("identity_id", "goal_id");
