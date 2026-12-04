-- Local-v2 completion facts may precede (or never have) a cloud occurrence.
-- Keep logical occurrence keys, all historical rows and account/routine ownership.
ALTER TABLE "routine_interactions"
  DROP CONSTRAINT IF EXISTS "routine_interactions_identity_id_routine_id_occurrence_key_fkey";
