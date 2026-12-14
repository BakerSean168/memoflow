ALTER TABLE "notification_desktop_cutovers"
  ADD COLUMN IF NOT EXISTS "task_reminder_cutover_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "task_reminder_resume_watermark" INTEGER,
  ADD COLUMN IF NOT EXISTS "task_reminder_rollback_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "task_reminders_local" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS "task_reminder_consumptions" (
  "id" TEXT PRIMARY KEY,
  "identity_id" TEXT NOT NULL REFERENCES "accounts" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "plan_id" TEXT NOT NULL,
  "occurrence_id" TEXT,
  "occurrence_key" TEXT,
  CHECK (("occurrence_id" IS NULL) = ("occurrence_key" IS NULL)),
  "schedule_revision" TEXT NOT NULL,
  "due_at" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS "task_reminder_consumptions_identity_id_plan_id_idx"
  ON "task_reminder_consumptions" ("identity_id", "plan_id");
