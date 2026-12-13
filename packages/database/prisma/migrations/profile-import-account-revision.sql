-- An account revision orders durable business writes, regardless of their entry
-- point (API, Web, MCP, background worker, archive import, or sync CRUD).
-- The migration only installs the invariant; it does not enable import.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE public.accounts IN SHARE ROW EXCLUSIVE MODE;

CREATE OR REPLACE FUNCTION public.profile_import_revision_catalog()
RETURNS TABLE(source_name text, owner_path text)
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  VALUES
    -- identity_id
    ('public.goals', 'identity_id'),
    ('public.key_results', 'identity_id'),
    ('public.goal_records', 'identity_id'),
    ('public.goal_contribution_retractions', 'identity_id'),
    ('public.goal_reviews', 'identity_id'),
    ('public.key_result_weight_snapshots', 'identity_id'),
    ('public.task_plans', 'identity_id'),
    ('public.task_occurrences', 'identity_id'),
    ('public.task_plan_history', 'identity_id'),
    ('public.labels', 'identity_id'),
    ('public.goal_labels', 'identity_id'),
    ('public.task_labels', 'identity_id'),
    ('public.relations', 'identity_id'),
    ('public.schedules', 'identity_id'),
    ('public.routine_definitions', 'identity_id'),
    ('public.routine_preferences', 'identity_id'),
    ('public.routine_profiles', 'identity_id'),
    ('public.routine_profile_memberships', 'identity_id'),
    ('public.routine_protocol_definitions', 'identity_id'),
    ('public.routine_protocol_sessions', 'identity_id'),
    ('public.routine_occurrences', 'identity_id'),
    ('public.routine_interactions', 'identity_id'),
    ('public.routine_temporary_overrides', 'identity_id'),
    ('public.routine_local_occurrences', 'identity_id'),
    ('public.routine_local_runtime_state', 'identity_id'),
    ('public.habits', 'identity_id'),
    ('public.wallet_accounts', 'identity_id'),
    ('public.wallet_transactions', 'identity_id'),
    ('public.user_preference_records', 'identity_id'),
    ('public.notifications', 'identity_id'),
    ('public.notification_preferences', 'identity_id'),
    ('public.notification_interactions', 'identity_id'),
    ('public.notification_sync_events', 'identity_id'),
    ('public.task_reminder_consumptions', 'identity_id'),
    ('public.goal_reminder_consumptions', 'identity_id'),
    ('public.knowledge_remote_bindings', 'identity_id'),
    ('public.knowledge_write_requests', 'identity_id'),
    ('public.ai_conversations', 'identity_id'),
    ('public.ai_conversation_attention', 'identity_id'),
    ('public.ai_execution_records', 'identity_id'),
    ('public.ai_permission_settings', 'identity_id'),
    ('public.ai_permission_rules', 'identity_id'),
    ('public.ai_provider_configs', 'identity_id'),
    ('public.ai_provider_onboarding_sessions', 'identity_id'),
    ('public.ai_provider_secrets', 'identity_id'),
    ('public.ai_agent_instances', 'identity_id'),
    ('public.ai_agent_instance_bindings', 'identity_id'),
    ('public.ai_agent_conversation_bindings', 'identity_id'),
    ('public.ai_assisted_workflows', 'identity_id'),
    -- id
    ('public.accounts', 'id'),
    ('public.notification_desktop_cutovers', 'id'),
    -- account_id
    ('public.account_avatars', 'account_id'),
    -- habit_id
    ('public.habit_occurrences', 'habit_id'),
    ('public.habit_streak_projections', 'habit_id'),
    -- habit_occurrence_id
    ('public.habit_check_ins', 'habit_occurrence_id'),
    -- knowledge_space_id
    ('public.knowledge_document_identities', 'knowledge_space_id'),
    -- knowledge_space_root
    ('public.knowledge_spaces', 'knowledge_space_root'),
    -- knowledge_binding_id
    ('public.remote_history_fences', 'knowledge_binding_id'),
    -- Mastra business facts are never replaced by the AI shell.
    ('mastra.mastra_threads', 'resourceId'),
    ('mastra.mastra_messages', 'resourceId'),
    ('mastra.mastra_workflow_snapshot', 'resourceId'),
    -- rebuilt or orchestration
    ('public.scheduled_invocations', NULL),
    ('public.invocation_attempts', NULL),
    ('public.scheduling_reconcile_operations', NULL),
    ('public.schedule_leases', NULL),
    ('public.schedule_rebuild_outbox', NULL),
    ('public.schedule_domain_event_outbox', NULL),
    ('public.schedule_event_consumer_receipt', NULL),
    ('public.schedule_event_delivery_log', NULL),
    ('public.task_goal_outbox', NULL),
    ('public.notification_delivery_decisions', NULL),
    ('public.notification_dispatch_outbox', NULL),
    ('public.knowledge_repository_installation_intents', NULL),
    ('public.remote_repository_observations', NULL),
    ('public.knowledge_projection_checkpoints', NULL),
    ('public.github_webhook_deliveries', NULL),
    ('public.knowledge_note_projections', NULL),
    ('public.knowledge_attachment_projections', NULL),
    ('public.knowledge_attachment_content_cache', NULL),
    ('public.knowledge_repository_leases', NULL),
    ('public.ai_goal_surface_leases', NULL),
    ('public.ai_knowledge_index_entries', NULL),
    ('public.ai_agent_registry_migrations', NULL),
    -- operations and audit
    ('public.profile_import_operations', NULL),
    ('public.profile_import_archives', NULL),
    ('public.profile_import_archive_chunks', NULL),
    ('public.profile_import_owner_presence', NULL),
    ('public.profile_import_sync_receipts', NULL),
    ('public.reliable_outbox_messages', NULL),
    ('public.reliable_inbox_receipts', NULL),
    ('public.reliable_projection_cursors', NULL),
    ('public.reliable_account_closure_operations', NULL),
    ('public.reliable_operation_audit_logs', NULL),
    ('public.external_mutation_receipts', NULL),
    ('public.external_agent_audit_events', NULL),
    ('public.ai_permission_audit', NULL),
    -- authentication and grants
    ('public.jwks', NULL),
    ('public.oauthClient', NULL),
    ('public.oauthResource', NULL),
    ('public.oauthClientResource', NULL),
    ('public.oauthRefreshToken', NULL),
    ('public.oauthAccessToken', NULL),
    ('public.oauthConsent', NULL),
    ('public.oauthClientAssertion', NULL),
    ('public.cloud_auth_users', NULL),
    ('public.cloud_auth_sessions', NULL),
    ('public.cloud_auth_provider_accounts', NULL),
    ('public.cloud_auth_verifications', NULL),
    ('public.cloud_auth_device_codes', NULL),
    ('public.external_agent_pats', NULL),
    ('public.external_agent_connections', NULL),
    ('public.profile_import_account_revisions', NULL),
    ('public._prisma_migrations', NULL)
$$;

CREATE OR REPLACE FUNCTION public.profile_import_revision_owner_column(owner_path text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE owner_path
    WHEN 'habit_occurrence_id' THEN 'occurrence_id'
    WHEN 'knowledge_space_root' THEN 'id'
    WHEN 'knowledge_binding_id' THEN 'binding_id'
    ELSE owner_path
  END
$$;

CREATE OR REPLACE FUNCTION public.profile_import_revision_coverage_current()
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM public.profile_import_revision_catalog() s
    WHERE s.owner_path IS NOT NULL AND (
      NOT EXISTS (
        SELECT 1 FROM pg_attribute a
        WHERE a.attrelid = to_regclass(s.source_name)
          AND a.attname = public.profile_import_revision_owner_column(s.owner_path)
          AND a.attnum > 0 AND NOT a.attisdropped
      )
      OR NOT EXISTS (
        SELECT 1 FROM pg_trigger t
        WHERE t.tgrelid = to_regclass(s.source_name)
          AND t.tgname = 'profile_import_revision_observe'
          AND t.tgenabled IN ('O', 'A')
          AND t.tgfoid = to_regprocedure('public.profile_import_revision_observe()')
          AND t.tgtype = 29  -- AFTER ROW INSERT | UPDATE | DELETE
      )
      OR NOT EXISTS (
        SELECT 1 FROM pg_trigger t
        WHERE t.tgrelid = to_regclass(s.source_name)
          AND t.tgname = 'profile_import_revision_on_truncate'
          AND t.tgenabled IN ('O', 'A')
          AND t.tgfoid = to_regprocedure('public.profile_import_revision_observe()')
          AND t.tgtype = 32  -- AFTER STATEMENT TRUNCATE
      )
    )
  ) AND NOT EXISTS (
    -- New owned fields can arrive in indirect children too. Require explicit
    -- classification of every relation in the two application schemas.
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'mastra') AND c.relkind IN ('r','p','f')
      AND NOT EXISTS (
        SELECT 1 FROM public.profile_import_revision_catalog() s
        WHERE s.source_name = n.nspname || '.' || c.relname
      )
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid
          AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e'
      )
  )
$$;

CREATE OR REPLACE FUNCTION public.profile_import_revision_owners(owner_path text, key text)
RETURNS SETOF text LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
BEGIN
  IF key IS NULL THEN RETURN; END IF;
  CASE owner_path
    WHEN 'habit_id' THEN
      RETURN QUERY SELECT h.identity_id FROM public.habits h WHERE h.id = key;
    WHEN 'habit_occurrence_id' THEN
      RETURN QUERY SELECT h.identity_id
        FROM public.habit_occurrences o JOIN public.habits h ON h.id = o.habit_id
        WHERE o.id = key;
    WHEN 'knowledge_binding_id' THEN
      RETURN QUERY SELECT b.identity_id FROM public.knowledge_remote_bindings b WHERE b.id = key;
    WHEN 'knowledge_space_id', 'knowledge_space_root' THEN
      RETURN QUERY SELECT b.identity_id FROM public.knowledge_remote_bindings b
        WHERE b.knowledge_space_id = key;
    ELSE
      RETURN NEXT key;
  END CASE;
END;
$$;

CREATE OR REPLACE FUNCTION public.profile_import_revision_observe()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  before_key text;
  after_key text;
  column_name text := public.profile_import_revision_owner_column(TG_ARGV[0]);
  owner_id text;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    UPDATE public.profile_import_account_revisions
      SET coverage_version = NULL, revision = revision + 1;
    RETURN NULL;
  END IF;

  IF TG_OP = 'UPDATE' AND to_jsonb(OLD) = to_jsonb(NEW) THEN RETURN NULL; END IF;
  IF TG_OP <> 'INSERT' THEN
    EXECUTE format('SELECT ($1).%I::text', column_name) INTO before_key USING OLD;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    EXECUTE format('SELECT ($1).%I::text', column_name) INTO after_key USING NEW;
  END IF;

  FOR owner_id IN
    SELECT id FROM public.profile_import_revision_owners(TG_ARGV[0], before_key) id
    UNION
    SELECT id FROM public.profile_import_revision_owners(TG_ARGV[0], after_key) id
    ORDER BY id
  LOOP
    -- This row is the serialization point for the later conditional upload.
    -- The increment is durable if and only if the business transaction commits.
    UPDATE public.profile_import_account_revisions SET revision = revision + 1 WHERE id = owner_id;
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.profile_import_revision_seed()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO public.profile_import_account_revisions (id, revision, coverage_version)
  VALUES (NEW.id, 0, CASE WHEN public.profile_import_revision_coverage_current() THEN 1 END);
  RETURN NEW;
END;
$$;

DO $$
DECLARE
  s record;
  relation_oid regclass;
  covered boolean;
BEGIN
  FOR s IN SELECT * FROM public.profile_import_revision_catalog()
    WHERE owner_path IS NOT NULL ORDER BY source_name
  LOOP
    relation_oid := to_regclass(s.source_name);
    IF relation_oid IS NULL THEN CONTINUE; END IF;
    EXECUTE format('LOCK TABLE %s IN SHARE ROW EXCLUSIVE MODE', relation_oid);
  END LOOP;

  LOCK TABLE public.profile_import_account_revisions IN SHARE ROW EXCLUSIVE MODE;
  FOR s IN SELECT * FROM public.profile_import_revision_catalog()
    WHERE owner_path IS NOT NULL ORDER BY source_name
  LOOP
    relation_oid := to_regclass(s.source_name);
    IF relation_oid IS NULL THEN CONTINUE; END IF;
    EXECUTE format('DROP TRIGGER IF EXISTS profile_import_revision_observe ON %s', relation_oid);
    EXECUTE format('DROP TRIGGER IF EXISTS profile_import_revision_on_truncate ON %s', relation_oid);
    IF NOT EXISTS (
      SELECT 1 FROM pg_attribute a
      WHERE a.attrelid = relation_oid
        AND a.attname = public.profile_import_revision_owner_column(s.owner_path)
        AND a.attnum > 0 AND NOT a.attisdropped
    ) THEN CONTINUE; END IF;
    EXECUTE format('CREATE TRIGGER profile_import_revision_observe AFTER INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION public.profile_import_revision_observe(%L)',
      relation_oid, s.owner_path);
    EXECUTE format('CREATE TRIGGER profile_import_revision_on_truncate AFTER TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION public.profile_import_revision_observe(%L)',
      relation_oid, s.owner_path);
  END LOOP;

  covered := public.profile_import_revision_coverage_current();
  INSERT INTO public.profile_import_account_revisions (id, revision, coverage_version)
  SELECT id, 0, CASE WHEN covered THEN 1 END FROM public.accounts
  ON CONFLICT (id) DO UPDATE
    SET revision = public.profile_import_account_revisions.revision + 1,
        coverage_version = EXCLUDED.coverage_version;
END;
$$;

DROP TRIGGER IF EXISTS profile_import_revision_seed ON public.accounts;
CREATE TRIGGER profile_import_revision_seed AFTER INSERT ON public.accounts
FOR EACH ROW EXECUTE FUNCTION public.profile_import_revision_seed();
COMMIT;
