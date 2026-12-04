-- Synchronized existence facts, not archives. Internal counts never replicate.
-- Run after schema reconciliation. Reapplying installs any newly available
-- sources and rebuilds the same projection before publishing its coverage.
BEGIN;
SET LOCAL lock_timeout = '5s';

LOCK TABLE public.accounts IN SHARE ROW EXCLUSIVE MODE;

CREATE OR REPLACE FUNCTION public.profile_import_presence_sources()
RETURNS TABLE(owner_name text, source_name text, identity_column text)
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  VALUES
    ('goal', 'public.goals', 'identity_id'),
    ('goal', 'public.habits', 'identity_id'),
    ('goal', 'public.wallet_accounts', 'identity_id'),
    ('goal', 'public.wallet_transactions', 'identity_id'),
    ('task', 'public.task_plans', 'identity_id'),
    ('task', 'public.task_occurrences', 'identity_id'),
    ('label', 'public.labels', 'identity_id'),
    ('schedule', 'public.schedules', 'identity_id'),
    ('routine', 'public.routine_definitions', 'identity_id'),
    ('routine', 'public.routine_profiles', 'identity_id'),
    ('routine', 'public.routine_protocol_definitions', 'identity_id'),
    ('routine', 'public.routine_protocol_sessions', 'identity_id'),
    ('routine', 'public.routine_occurrences', 'identity_id'),
    ('routine', 'public.routine_interactions', 'identity_id'),
    ('repository', 'public.knowledge_remote_bindings', 'identity_id'),
    ('repository', 'public.knowledge_write_requests', 'identity_id'),
    ('ai', 'public.ai_conversations', 'identity_id'),
    ('ai', 'public.ai_execution_records', 'identity_id'),
    ('ai', 'public.ai_provider_configs', 'identity_id'),
    ('ai', 'public.ai_provider_secrets', 'identity_id'),
    ('ai', 'public.ai_provider_onboarding_sessions', 'identity_id'),
    ('ai', 'mastra.mastra_threads', 'resourceId'),
    ('ai', 'mastra.mastra_messages', 'resourceId'),
    ('ai', 'mastra.mastra_workflow_snapshot', 'resourceId'),
    ('notification', 'public.notifications', 'identity_id'),
    ('notification', 'public.notification_interactions', 'identity_id'),
    ('relation', 'public.relations', 'identity_id')
$$;

CREATE OR REPLACE FUNCTION public.profile_import_presence_owner_coverage()
RETURNS TABLE(owner_name text, covered boolean)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT s.owner_name, bool_and(
    EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgrelid = to_regclass(s.source_name)
        AND tgname = 'profile_import_presence_observe'
        AND tgenabled IN ('O', 'A')
    )
  )
  FROM public.profile_import_presence_sources() s
  GROUP BY s.owner_name
$$;

CREATE OR REPLACE FUNCTION public.profile_import_presence_seed()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO public.profile_import_owner_presence
    (id, identity_id, owner, coverage_version, fact_count, present)
  SELECT NEW.id || ':' || owner_name, NEW.id, owner_name,
    CASE WHEN covered THEN 1 END, 0, false
  FROM public.profile_import_presence_owner_coverage();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.profile_import_presence_observe()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  before_id text;
  after_id text;
  change_record record;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    -- A table-wide administrative change cannot be represented by row deltas.
    UPDATE public.profile_import_owner_presence SET coverage_version = NULL WHERE owner = TG_ARGV[0];
    RETURN NULL;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    EXECUTE format('SELECT ($1).%I::text', TG_ARGV[1]) INTO before_id USING OLD;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    EXECUTE format('SELECT ($1).%I::text', TG_ARGV[1]) INTO after_id USING NEW;
  END IF;
  IF before_id IS NOT DISTINCT FROM after_id THEN RETURN NULL; END IF;

  FOR change_record IN
    SELECT * FROM (VALUES (before_id, -1), (after_id, 1)) AS d(identity, delta)
    WHERE d.identity IS NOT NULL ORDER BY d.identity
  LOOP
    -- Concurrent transactions serialize on the owner counter, not a stale
    -- re-count of a different MVCC snapshot. A missing row is never proof.
    UPDATE public.profile_import_owner_presence
      SET fact_count = greatest(0, fact_count + change_record.delta),
          present = fact_count + change_record.delta > 0,
          coverage_version = CASE WHEN fact_count + change_record.delta < 0 THEN NULL ELSE coverage_version END
      WHERE id = change_record.identity || ':' || TG_ARGV[0]
        AND coverage_version = 1;
  END LOOP;
  RETURN NULL;
END;
$$;

DO $$
DECLARE
  source_record record;
  relation_oid regclass;
BEGIN
  -- First lock every available source. Deltas and the backfill cannot overlap.
  FOR source_record IN SELECT * FROM public.profile_import_presence_sources() ORDER BY source_name
  LOOP
    relation_oid := to_regclass(source_record.source_name);
    IF relation_oid IS NULL THEN CONTINUE; END IF;
    EXECUTE format('LOCK TABLE %s IN SHARE ROW EXCLUSIVE MODE', relation_oid);
  END LOOP;
  LOCK TABLE public.profile_import_owner_presence IN SHARE ROW EXCLUSIVE MODE;

  FOR source_record IN SELECT * FROM public.profile_import_presence_sources() ORDER BY source_name
  LOOP
    relation_oid := to_regclass(source_record.source_name);
    IF relation_oid IS NULL THEN CONTINUE; END IF;
    EXECUTE format('DROP TRIGGER IF EXISTS profile_import_presence_observe ON %s', relation_oid);
    EXECUTE format('CREATE TRIGGER profile_import_presence_observe AFTER INSERT OR DELETE OR UPDATE OF %I ON %s FOR EACH ROW EXECUTE FUNCTION public.profile_import_presence_observe(%L, %L)',
      source_record.identity_column, relation_oid, source_record.owner_name, source_record.identity_column);
    EXECUTE format('DROP TRIGGER IF EXISTS profile_import_presence_on_truncate ON %s', relation_oid);
    EXECUTE format('CREATE TRIGGER profile_import_presence_on_truncate AFTER TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION public.profile_import_presence_observe(%L, %L)',
      relation_oid, source_record.owner_name, source_record.identity_column);
  END LOOP;

  INSERT INTO public.profile_import_owner_presence
    (id, identity_id, owner, coverage_version, fact_count, present)
  SELECT a.id || ':' || c.owner_name, a.id, c.owner_name,
    CASE WHEN c.covered THEN 1 END, 0, false
  FROM public.accounts a CROSS JOIN public.profile_import_presence_owner_coverage() c
  ON CONFLICT (id) DO UPDATE
    SET coverage_version = EXCLUDED.coverage_version, fact_count = 0, present = false;

  FOR source_record IN SELECT * FROM public.profile_import_presence_sources() ORDER BY source_name
  LOOP
    relation_oid := to_regclass(source_record.source_name);
    IF relation_oid IS NULL THEN CONTINUE; END IF;
    EXECUTE format(
      'UPDATE public.profile_import_owner_presence p
        SET fact_count = p.fact_count + grouped.count, present = true
        FROM (SELECT %1$I AS identity, count(*) AS count FROM %2$s GROUP BY %1$I) grouped
        WHERE p.identity_id = grouped.identity AND p.owner = %3$L AND p.coverage_version = 1',
      source_record.identity_column, relation_oid, source_record.owner_name);
  END LOOP;
END;
$$;

DROP TRIGGER IF EXISTS profile_import_presence_seed ON public.accounts;
CREATE TRIGGER profile_import_presence_seed AFTER INSERT ON public.accounts
FOR EACH ROW EXECUTE FUNCTION public.profile_import_presence_seed();
COMMIT;
