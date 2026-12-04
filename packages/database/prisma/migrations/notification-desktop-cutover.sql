ALTER TABLE "notification_sync_events"
  ADD COLUMN IF NOT EXISTS "stream_position" SERIAL NOT NULL,
  ADD COLUMN IF NOT EXISTS "legacy_fact_key" TEXT;

CREATE TABLE IF NOT EXISTS "notification_desktop_cutovers" (
  "id" TEXT PRIMARY KEY REFERENCES "accounts" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "protocol_version" INTEGER NOT NULL,
  "watermark" INTEGER NOT NULL,
  "mode" TEXT NOT NULL
);

ALTER TABLE "notifications"
  ADD COLUMN IF NOT EXISTS "desktop_historic" BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS "notification_sync_events_identity_id_legacy_fact_key_kind_key"
  ON "notification_sync_events" ("identity_id", "legacy_fact_key", "kind");
