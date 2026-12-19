import { describe, expect, it } from 'vitest';

import {
  POWERSYNC_TIME_FIELDS_BY_TABLE,
  POWERSYNC_VERSION_GUARDED_TABLES,
  PowerSyncAppSchema,
} from './index';

function getColumnType(tableName: keyof typeof PowerSyncAppSchema.props, columnName: string) {
  const table = PowerSyncAppSchema.props[tableName];
  const column = table.columns.find((entry) => entry.name === columnName);
  return column?.type;
}

describe('PowerSyncAppSchema', () => {
  it('keeps local Agent settings, bindings and display history out of synchronization', () => {
    for (const name of [
      'ai_local_agent_connections',
      'ai_local_conversations',
      'ai_local_conversation_items',
      'ai_local_mcp_clients',
      'task_agent_mutation_receipts',
      'goal_operation_receipts',
      'routine_agent_mutation_receipts',
      'task_local_reminder_plans',
      'task_local_reminder_cutovers',
      'goal_local_reminder_plans',
      'goal_local_reminder_cutovers',
      'task_goal_outbox',
    ] as const) {
      const table = PowerSyncAppSchema.tables.find((candidate) => candidate.name === name);
      expect(table, name).toBeDefined();
      expect(table?.localOnly, name).toBe(true);
      expect(table?.columns.find((column) => column.name === 'identity_id')?.type).toBe('TEXT');
    }
  });
  it('keeps the local Account row out of the sync upload surface', () => {
    // The Account row is device-local truth (absent from sync rules). A synced
    // declaration queued the bootstrap account write as local data, which the
    // SDK then refused to reconcile, blocking the first user_data checkpoint.
    const table = PowerSyncAppSchema.tables.find((candidate) => candidate.name === 'accounts');
    expect(table).toBeDefined();
    expect(table?.localOnly).toBe(true);
  });

  it('keeps the local Attention projection out of the upload queue', () => {
    // Assistant runs write this row on every attention transition. It has no
    // API mapping and no download rule: declaring it synced queued an upload
    // the API could never apply and wedged every unrelated business edit.
    const table = PowerSyncAppSchema.props.ai_conversation_attention;
    expect(table.localOnly).toBe(true);
  });

  it('tracks the composite business key needed to upload label-link DELETEs', () => {
    // A real PowerSync DELETE carries only the row id and the tracked previous
    // values. Without these columns the API cannot resolve (identity, subject,
    // label) and the DELETE fails on every retry.
    expect(PowerSyncAppSchema.props.goal_labels.trackPrevious).toEqual({
      columns: ['goal_id', 'label_id'],
    });
    expect(PowerSyncAppSchema.props.task_labels.trackPrevious).toEqual({
      columns: ['task_plan_id', 'label_id'],
    });
  });

  it('declares version-guarded tables that exist in the synced schema without duplicates', () => {
    const synced = new Set(
      PowerSyncAppSchema.tables.filter((table) => !table.localOnly).map((table) => table.name),
    );
    expect(POWERSYNC_VERSION_GUARDED_TABLES.filter((table) => !synced.has(table))).toEqual([]);
    expect(new Set(POWERSYNC_VERSION_GUARDED_TABLES).size).toBe(
      POWERSYNC_VERSION_GUARDED_TABLES.length,
    );
  });

  it('tracks the previous version and owner of each deletable versioned row', () => {
    for (const table of POWERSYNC_VERSION_GUARDED_TABLES) {
      if (table === 'scheduled_invocations') continue;
      expect(PowerSyncAppSchema.props[table].trackPrevious, table).toMatchObject({
        columns: expect.arrayContaining(['identity_id', 'version']),
      });
    }
  });
  it('syncs Notification events without exposing desktop materialization or delivery receipts', () => {
    expect(PowerSyncAppSchema.props.notification_sync_events.localOnly).toBe(false);
    for (const table of [
      'routine_local_notification_requested_outbox',
      'routine_local_notifications',
      'routine_local_notification_delivery_decisions',
      'routine_local_notification_dispatch_outbox',
      'routine_local_desktop_delivery_acks',
      'notification_desktop_sync_receipts',
      'notification_desktop_interactions',
    ] as const)
      expect(PowerSyncAppSchema.props[table].localOnly).toBe(true);
  });

  it('syncs GoalRecord authorship separately from correlation and recordedAt', () => {
    for (const name of ['authorship', 'source_type', 'source_id', 'recorded_at'])
      expect(getColumnType('goal_records', name)).toBe('TEXT');
  });
  it('keeps the key sync tables in the exported schema', () => {
    expect(PowerSyncAppSchema.props).toHaveProperty('user_preference_records');
    expect(PowerSyncAppSchema.props).toHaveProperty('task_plans');
    expect(PowerSyncAppSchema.props).toHaveProperty('relations');
    expect(PowerSyncAppSchema.props).not.toHaveProperty('schedule_tasks');
    expect(PowerSyncAppSchema.props).not.toHaveProperty('schedule_executions');
    expect(PowerSyncAppSchema.props).not.toHaveProperty('schedule_statistics');
    expect(PowerSyncAppSchema.props).toHaveProperty('scheduled_invocations');
    expect(PowerSyncAppSchema.props).toHaveProperty('invocation_attempts');
    expect(PowerSyncAppSchema.props).toHaveProperty('notifications');
    expect(PowerSyncAppSchema.props).toHaveProperty('routine_definitions');
    expect(PowerSyncAppSchema.props).toHaveProperty('routine_preferences');
    expect(PowerSyncAppSchema.props).toHaveProperty('notification_delivery_decisions');
    expect(PowerSyncAppSchema.props).not.toHaveProperty('ai_conversations');
    for (const retired of [
      'repositories',
      'repository_explorers',
      'repository_statistics',
      'folders',
      'resources',
      'repository_resources',
    ]) {
      expect(PowerSyncAppSchema.props).not.toHaveProperty(retired);
    }
    expect(PowerSyncAppSchema.tables).toHaveLength(Object.keys(PowerSyncAppSchema.props).length);
  });

  it('keeps permission policy data out of the PowerSync upload schema', () => {
    for (const name of ['ai_permission_settings', 'ai_permission_rules', 'ai_permission_audit']) {
      expect(PowerSyncAppSchema.props).not.toHaveProperty(name);
    }
  });

  it('promotes the Routine local-v2 occurrence and runtime-state tables to synced tables', () => {
    for (const name of ['routine_local_occurrences', 'routine_local_runtime_state'] as const) {
      const table = PowerSyncAppSchema.tables.find((candidate) => candidate.name === name);
      expect(table, name).toBeDefined();
      expect(table?.localOnly, name).not.toBe(true);
      expect(table?.columns.find((column) => column.name === 'identity_id')?.type).toBe('TEXT');
    }
    // Device-presentation tables stay local: syncing them would let one device
    // claim another device's dispatch.
    for (const name of [
      'routine_local_notification_requested_outbox',
      'routine_local_notification_dispatch_outbox',
      'routine_local_desktop_delivery_acks',
    ] as const) {
      const table = PowerSyncAppSchema.tables.find((candidate) => candidate.name === name);
      expect(table?.localOnly, name).toBe(true);
    }
  });

  it('syncs the Routine durable activation boundary with definition state', () => {
    expect(getColumnType('routine_definitions', 'identity_id')).toBe('TEXT');
    expect(getColumnType('routine_definitions', 'trigger_json')).toBe('TEXT');
    expect(getColumnType('routine_definitions', 'activated_at')).toBe('TEXT');
  });

  it('syncs the identity-scoped Routine master gate as durable state', () => {
    expect(getColumnType('routine_preferences', 'identity_id')).toBe('TEXT');
    expect(getColumnType('routine_preferences', 'global_enabled')).toBe('INTEGER');
    expect(getColumnType('routine_preferences', 'version')).toBe('INTEGER');
  });

  it('keeps canonical preference namespace rows as independent typed sync units', () => {
    expect(getColumnType('user_preference_records', 'identity_id')).toBe('TEXT');
    expect(getColumnType('user_preference_records', 'namespace')).toBe('TEXT');
    expect(getColumnType('user_preference_records', 'payload')).toBe('TEXT');
    expect(getColumnType('user_preference_records', 'revision')).toBe('INTEGER');
    expect(PowerSyncAppSchema.props.user_preference_records.trackPrevious).toBe(true);
  });

  it('syncs generic Relation rows with stable scalar identity columns', () => {
    expect(getColumnType('relations', 'identity_id')).toBe('TEXT');
    expect(getColumnType('relations', 'subject_type')).toBe('TEXT');
    expect(getColumnType('relations', 'subject_id')).toBe('TEXT');
    expect(getColumnType('relations', 'relation_type')).toBe('TEXT');
    expect(getColumnType('relations', 'object_type')).toBe('TEXT');
    expect(getColumnType('relations', 'object_id')).toBe('TEXT');
  });

  it('syncs the first-class Goal description with the Goal root', () => {
    expect(getColumnType('goals', 'name')).toBe('TEXT');
    expect(getColumnType('goals', 'summary')).toBe('TEXT');
    expect(getColumnType('goals', 'description')).toBe('TEXT');
  });

  it('preserves critical task relation and schedule column types', () => {
    expect(getColumnType('task_plans', 'goal_id')).toBe('TEXT');
    expect(getColumnType('task_plans', 'key_result_id')).toBe('TEXT');
    expect(getColumnType('task_plans', 'goal_record_value')).toBe('REAL');
    expect(getColumnType('task_plans', 'goal_progress_mode')).toBe('TEXT');
    expect(getColumnType('task_plans', 'goal_suggested_value')).toBe('REAL');
    expect(getColumnType('task_plans', 'goal_progress_trigger')).toBe('TEXT');
    expect(getColumnType('task_plans', 'goal_binding')).toBeUndefined();
    expect(getColumnType('task_plans', 'schedule')).toBe('TEXT');
    expect(getColumnType('task_plans', 'reminder_config')).toBe('TEXT');
    for (const retired of [
      'time_config_type',
      'recurrence_rule_type',
      'reminder_config_enabled',
      'last_generated_date',
      'generate_ahead_days',
    ]) {
      expect(getColumnType('task_plans', retired)).toBeUndefined();
    }
  });

  it('keeps Desktop provider connections host-local with their SecretVault refs', () => {
    const connectionTable = PowerSyncAppSchema.props.ai_provider_configs;
    const secretTable = PowerSyncAppSchema.props.ai_provider_secrets;
    expect(connectionTable).toBeDefined();
    expect(connectionTable.localOnly).toBe(true);
    expect(secretTable).toBeDefined();
    expect(secretTable.localOnly).toBe(true);
    expect(getColumnType('ai_provider_configs', 'credential_ref')).toBe('TEXT');
  });

  it('keeps the Desktop AI knowledge index device-local and stable-id keyed', () => {
    const table = PowerSyncAppSchema.props.ai_knowledge_index_entries_local;
    expect(table).toBeDefined();
    expect(table.localOnly).toBe(true);
    expect(getColumnType('ai_knowledge_index_entries_local', 'identity_id')).toBe('TEXT');
    expect(getColumnType('ai_knowledge_index_entries_local', 'repository_id')).toBe('TEXT');
    expect(getColumnType('ai_knowledge_index_entries_local', 'knowledge_space_id')).toBe('TEXT');
    expect(getColumnType('ai_knowledge_index_entries_local', 'knowledge_document_id')).toBe('TEXT');
    expect(getColumnType('ai_knowledge_index_entries_local', 'source_path')).toBe('TEXT');
    expect(getColumnType('ai_knowledge_index_entries_local', 'source_content_hash')).toBe('TEXT');
    expect(getColumnType('ai_knowledge_index_entries_local', 'metadata_json')).toBe('TEXT');
  });

  it('keeps notification payload columns serialized as text', () => {
    expect(getColumnType('notifications', 'metadata')).toBe('TEXT');
    expect(getColumnType('notifications', 'is_read')).toBe('INTEGER');
    expect(getColumnType('notification_dispatch_outbox', 'payload_json')).toBe('TEXT');
  });

  it('excludes phantom tables that do not exist in the Prisma schema', () => {
    expect(PowerSyncAppSchema.props).not.toHaveProperty('documents');
    expect(PowerSyncAppSchema.props).not.toHaveProperty('document_versions');
    expect(PowerSyncAppSchema.props).not.toHaveProperty('document_links');
    expect(PowerSyncAppSchema.props).not.toHaveProperty('goal_statistics');
    expect(PowerSyncAppSchema.props).not.toHaveProperty('schedule_jobs');
    expect(PowerSyncAppSchema.props).not.toHaveProperty('editor_workspaces');
    expect(PowerSyncAppSchema.props).not.toHaveProperty('editor_workspace_sessions');
    expect(PowerSyncAppSchema.props).not.toHaveProperty('editor_workspace_session_groups');
    expect(PowerSyncAppSchema.props).not.toHaveProperty('editor_workspace_session_group_tabs');
  });

  it('declares explicit instant/ymd semantics for every TEXT temporal column in PowerSyncAppSchema', () => {
    const schemaProps = PowerSyncAppSchema.props as Record<
      string,
      { columns: ReadonlyArray<{ name: string; type: string }> }
    >;

    for (const [tableName, fields] of Object.entries(POWERSYNC_TIME_FIELDS_BY_TABLE)) {
      const table = schemaProps[tableName];
      expect(table, `Missing table ${tableName} in PowerSyncAppSchema`).toBeDefined();
      for (const [colName, semantic] of Object.entries(fields)) {
        const column = table.columns.find((entry) => entry.name === colName);
        expect(column, `Missing ${tableName}.${colName}`).toBeDefined();
        expect(column?.type, `${tableName}.${colName} must be TEXT`).toBe('TEXT');
        expect(['instant', 'ymd']).toContain(semantic);
      }
    }

    const temporalNamePattern =
      /(_at|_date|_start|_end|_for|_time|run_at|started|finished|consumed|cached|observed|confirmed|projected|dispatched|available|processed|evaluated|occurred)$/i;

    for (const table of PowerSyncAppSchema.tables) {
      const declared = (
        POWERSYNC_TIME_FIELDS_BY_TABLE as Record<string, Record<string, string> | undefined>
      )[table.name];
      for (const col of table.columns) {
        if (col.type === 'TEXT' && temporalNamePattern.test(col.name)) {
          expect(
            declared?.[col.name],
            `Undeclared TEXT temporal column ${table.name}.${col.name}`,
          ).toBeDefined();
        }
      }
    }
  });
});
