import { ResultErrorException } from '@memoflow/transport-contracts/result';
import { createHash } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type { ProfileImportBlocker } from '@memoflow/data-portability-contracts';
import { profileImportDigest } from '@memoflow/data-portability';

// Reviewed owner facts represented by V3. Everything else is retained by default.
const portableTables = new Set([
  'accounts',
  'user_preference_records',
  'goals',
  'key_results',
  'goal_records',
  'goal_contribution_retractions',
  'goal_reviews',
  'labels',
  'goal_labels',
  'task_labels',
  'task_plans',
  'task_occurrences',
  'schedules',
  'routine_definitions',
  'routine_preferences',
  'routine_profiles',
  'routine_profile_memberships',
  'routine_occurrences',
  'routine_interactions',
  'routine_temporary_overrides',
  'notifications',
  'notification_interactions',
  'notification_preferences',
]);
// T3 owns new history. Skip retired conversation rows before scanning or hashing them.
const retiredHistoryTables = new Set([
  'ai_conversations',
  'ai_local_conversations',
  'ai_local_conversation_items',
  'ai_agent_conversation_bindings',
  'ai_conversation_attention',
  'ai_conversation_event_metadata',
  'ai_conversation_event_heads',
  'ai_conversation_event_states',
  'ai_conversation_event_log',
  'ai_attention_event_metadata',
  'ai_attention_event_heads',
  'ai_attention_event_states',
  'ai_attention_event_log',
]);
const technicalTables = new Set([
  'goal_operation_receipts',
  'account_profile_sync_outbox',
  'account_profile_sync_snapshot',
  'account_profile_avatar_sync',
  'scheduling_reconcile_operations',
  'scheduled_invocations',
  'invocation_attempts',
  'schedule_domain_event_outbox',
  'notification_delivery_decisions',
  'notification_dispatch_outbox',
  'desktop_delivery_acks',
  'task_goal_outbox',
  'ai_knowledge_index_entries_local',
  'ai_permission_settings_local',
  'ai_permission_rules_local',
  'ai_permission_audit_local',
]);
const powerSyncInternalTables = new Set([
  'ps_buckets',
  'ps_crud',
  'ps_kv',
  'ps_migration',
  'ps_oplog',
  'ps_stream_subscriptions',
  'ps_sync_state',
  'ps_tx',
  'ps_updated_rows',
]);
const technicalFiles = new Set([
  'db/powersync.sqlite',
  'db/powersync.sqlite-wal',
  'db/powersync.sqlite-shm',
  'db/snapshot-meta.json',
  'storage/context/.context-lock.db',
  'storage/context/.context-lock.db-wal',
  'storage/context/.context-lock.db-shm',
  'storage/context/.context-lock.db-journal',
  'storage/context/context-index.db',
  'storage/context/context-index.db-wal',
  'storage/context/context-index.db-shm',
  'storage/context/context-index.db-journal',
  'ui/main-window-state.json',
  'storage/local-mcp/host.json',
  'storage/local-mcp/endpoint.json',
]);

/**
 * Retired transcript sidecar files are ordinary legacy files during import:
 * they are neither read nor treated as blockers or proof.
 */
const retiredSidecarFiles = new Set([
  'storage/mastra.db',
  'storage/mastra.db-wal',
  'storage/mastra.db-shm',
]);

/**
 * Fresh Profiles are seeded with removable Codex/DSH connections (#1528) and
 * the Agent registry persists an identity mapping for each on first list.
 * Those pristine defaults are product state, not user data: they must not
 * block copying the Profile, or every new local account becomes uncopyable.
 * Any user-created or user-modified connection (and any mapping that does not
 * belong to a pristine seed) still blocks, retaining the source.
 */
const seededAgentDefaults: Record<string, string> = { codex: 'Codex', dsh: 'DSH' };
const seededAgentTables = new Set(['ai_local_agent_connections', 'ai_agent_native_mappings']);

function pristineSeededConnection(
  row: Record<string, unknown>,
): { driver: string; identityId: string } | null {
  if (typeof row.id !== 'string' || typeof row.identity_id !== 'string' || !row.identity_id)
    return null;
  let record: Record<string, unknown>;
  try {
    record = z.record(z.string(), z.unknown()).parse(JSON.parse(String(row.record_json)));
  } catch {
    return null;
  }
  const driver = typeof record.driver === 'string' ? record.driver : '';
  const expectedKeys = [
    'createdAt',
    'driver',
    'enabled',
    'executablePath',
    'id',
    'instanceSlug',
    'name',
    'nativePermissionMode',
    'revision',
    'updatedAt',
    'writeScopes',
  ];
  if (
    Object.keys(record).sort().join(',') !== expectedKeys.join(',') ||
    seededAgentDefaults[driver] !== record.name ||
    record.id !== row.id ||
    record.instanceSlug !== driver ||
    record.executablePath !== driver ||
    record.enabled !== true ||
    record.nativePermissionMode !== 'supervised' ||
    !Array.isArray(record.writeScopes) ||
    record.writeScopes.length !== 0 ||
    record.revision !== 1 ||
    record.createdAt !== record.updatedAt
  )
    return null;
  return { driver, identityId: row.identity_id };
}

export async function inspectProfileSource(db: IElectronDatabase, profileDir: string) {
  const blockers: ProfileImportBlocker[] = [];
  const proof: { name: string; digest: string }[] = [];
  const block = (field: string, reason: ProfileImportBlocker['reason'] = 'unsupported_user_data') =>
    blockers.push({ capability: 'local-source', reason, field });
  const tables = z
    .array(z.object({ name: z.string() }))
    .parse(
      await db.getAll(
        "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
      ),
    );
  const names = new Set(tables.map((table) => table.name));
  const seededAgentRows = new Map<string, Record<string, unknown>[]>();
  for (const { name } of tables) {
    // PowerSync internal storage backs logical views; inspect each view once.
    if (powerSyncInternalTables.has(name) || retiredHistoryTables.has(name)) continue;
    if (/^ps_data(?:_local)?__/.test(name)) {
      const logical = name.replace(/^ps_data(?:_local)?__/, '');
      if (!names.has(logical)) block(name, 'unknown');
      continue;
    }
    const quoted = '"' + name.replace(/"/g, '""') + '"';
    const rows = z
      .array(z.record(z.string(), z.unknown()))
      .parse(await db.getAll(`SELECT * FROM ${quoted} LIMIT 10001`));
    if (rows.length > 10000)
      throw new ResultErrorException('SOURCE_INVENTORY_LIMIT', 'SOURCE_INVENTORY_LIMIT');
    const normalized = rows.map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([key, value]) => [
          key,
          Buffer.isBuffer(value) ? { binary: value.toString('base64') } : value,
        ]),
      ),
    );
    proof.push({ name, digest: profileImportDigest(normalized.map(profileImportDigest).sort()) });
    if (!rows.length) continue;
    if (seededAgentTables.has(name)) seededAgentRows.set(name, rows);
    else if (!portableTables.has(name) && !technicalTables.has(name)) block(name);
    if (rows.some((row) => row.deleted_at != null)) block(`${name}:deleted-facts`);
    if (
      name === 'notifications' &&
      rows.some(
        (row) =>
          row.related_entity_id != null ||
          (row.navigation_intent != null && row.navigation_intent !== 'null') ||
          row.correlation_id != null ||
          row.causation_id != null ||
          (row.actions != null &&
            z
              .array(z.object({ kind: z.string() }).passthrough())
              .parse(JSON.parse(String(row.actions)))
              .some((action) => action.kind !== 'archive')),
      )
    )
      block('notifications:links-and-actions');
    if (
      name === 'notification_interactions' &&
      rows.some(
        (row) =>
          row.command_receipt_id != null || row.correlation_id != null || row.causation_id != null,
      )
    )
      block('notification_interactions:command-links');
    if (
      name === 'notification_preferences' &&
      rows.some((row) => row.quiet_hours != null && row.quiet_hours !== 'null')
    )
      block('notification_preferences:quiet-hours');
    if (
      name === 'notifications' &&
      rows.some(
        (row) =>
          row.metadata != null &&
          Object.entries(
            z.record(z.string(), z.unknown()).parse(JSON.parse(String(row.metadata))),
          ).some(([key, value]) => !['icon', 'image', 'color'].includes(key) && value != null),
      )
    )
      block('notifications:metadata');
    if (name === 'goals' && rows.some((row) => row.sort_order != null && row.sort_order !== 0))
      block('goals:custom-order');
    if (name === 'key_results' && rows.some((row) => row.order != null && row.order !== 0))
      block('key_results:custom-order');
    if (
      name === 'goal_records' &&
      rows.some(
        (row) => row.source_id != null || (row.authorship != null && row.authorship !== 'Manual'),
      )
    )
      block('goal_records:authorship');
    // Pending reliable work cannot be discarded even when its table is technical.
    if (
      ['task_goal_outbox', 'notification_dispatch_outbox'].includes(name) &&
      rows.some((row) =>
        ['pending', 'processing', 'failed'].includes(String(row.status).toLowerCase()),
      )
    )
      block(`${name}:pending-work`);
  }
  const pristineSeeds = new Map<string, { driver: string; identityId: string }>();
  const connectionRows = seededAgentRows.get('ai_local_agent_connections') ?? [];
  for (const row of connectionRows) {
    const seed = pristineSeededConnection(row);
    if (seed) pristineSeeds.set(String(row.id), seed);
  }
  if (
    pristineSeeds.size !== connectionRows.length ||
    new Set([...pristineSeeds.values()].map((seed) => seed.driver)).size !== pristineSeeds.size
  )
    block('ai_local_agent_connections');
  const mappingRows = seededAgentRows.get('ai_agent_native_mappings') ?? [];
  if (
    mappingRows.some((row) => {
      const seed =
        typeof row.connection_id === 'string' ? pristineSeeds.get(row.connection_id) : undefined;
      return !seed || row.instance_id !== seed.driver || row.identity_id !== seed.identityId;
    })
  )
    block('ai_agent_native_mappings');
  let fileCount = 0;
  let bytes = 0;
  async function walk(directory: string): Promise<void> {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (++fileCount > 10000)
        throw new ResultErrorException('SOURCE_INVENTORY_LIMIT', 'SOURCE_INVENTORY_LIMIT');
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(profileDir, absolute).split(path.sep).join('/');
      if (retiredSidecarFiles.has(relative)) continue;
      if (entry.isSymbolicLink()) {
        block(relative);
        proof.push({ name: relative, digest: profileImportDigest(await fs.readlink(absolute)) });
      } else if (entry.isDirectory()) {
        // Keep both T3 homes untouched. Business copy is safe, deleting the source is not.
        if (relative === 't3code') block(relative, 'preserved_target');
        else await walk(absolute);
      } else if (
        entry.isFile() &&
        !technicalFiles.has(relative) &&
        !/^storage\/local-mcp\/(?:host|endpoint)\.json\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.tmp$/.test(
          relative,
        ) &&
        !/^storage\/local-agents\/model-catalog\/[a-f0-9]{64}\.json(?:\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.tmp)?$/.test(
          relative,
        )
      ) {
        const stat = await fs.stat(absolute);
        bytes += stat.size;
        if (bytes > 512 * 1024 * 1024)
          throw new ResultErrorException('SOURCE_INVENTORY_LIMIT', 'SOURCE_INVENTORY_LIMIT');
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(absolute)) hash.update(chunk);
        proof.push({ name: relative, digest: hash.digest('hex') });
        block(relative);
      } else if (!entry.isFile()) block(relative, 'unknown');
    }
  }
  await walk(profileDir);
  return {
    digest: profileImportDigest(proof.sort((a, b) => a.name.localeCompare(b.name))),
    blockers,
  };
}
