-- Deploy before application access writes. Keep record_json readable during rollback.
ALTER TABLE "ai_permission_settings" ADD COLUMN IF NOT EXISTS "access_json" TEXT;
ALTER TABLE "ai_permission_audit" ADD COLUMN IF NOT EXISTS "access_json" TEXT;
