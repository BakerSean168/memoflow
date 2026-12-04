CREATE TABLE IF NOT EXISTS "notification_sync_events" (
  "id" TEXT PRIMARY KEY,
  "identity_id" TEXT NOT NULL REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "request_id" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "event_json" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "notification_sync_events_identity_id_request_id_kind_key"
  ON "notification_sync_events" ("identity_id", "request_id", "kind");
