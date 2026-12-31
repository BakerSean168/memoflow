import { createHash } from 'node:crypto';
import {
  type PermissionAuditRecord,
  PermissionAuditRecordSchema,
  PermissionRuleSchema,
  PermissionSettingsSchema,
  type PermissionSettings,
} from '@memoflow/ai-contracts';
import { PermissionStorageInvalidError, type PermissionRepository } from './permission.repository';

export function permissionId(owner: string, suffix: string): string {
  return `${createHash('sha256').update(owner).digest('hex')}:${suffix}`;
}

// The legacy client uses strict JSON and knows nothing about per-application modes.
// Once migrated, keep a read-only rollback view even after the last revocation.
function rollbackView(revision: number) {
  return { preset: 'read_only', agentPresets: {}, revision, migratedFrom: 'application-access-v1' };
}

export function encodeSettings(input: PermissionSettings, scope: PermissionRepository['scope']) {
  const settings = PermissionSettingsSchema.parse(input);
  const { revision, migration } = settings;
  if (migration && (migration.scope !== scope || migration.sourceRevision >= revision))
    throw new PermissionStorageInvalidError();
  const guarded = Boolean(migration || settings.applicationAccess);
  return {
    revision,
    recordJson: JSON.stringify(guarded ? rollbackView(revision) : settings),
    accessJson: guarded ? JSON.stringify(settings) : null,
  };
}

export function decodeSettings(
  rows: Array<{ id: string; revision: number; recordJson: string; accessJson: string | null }>,
  owner: string,
  scope: PermissionRepository['scope'],
): PermissionSettings | null {
  const row = rows[0];
  if (!row) return null;
  try {
    if (rows.length !== 1 || row.id !== permissionId(owner, 'settings'))
      throw new PermissionStorageInvalidError();
    const raw = JSON.parse(row.accessJson ?? row.recordJson);
    // Defaults are for creating settings, never evidence that a damaged row is new.
    const settings = PermissionSettingsSchema.parse(raw);
    if (
      raw.preset === undefined ||
      raw.revision !== row.revision ||
      settings.revision !== row.revision
    )
      throw new PermissionStorageInvalidError();
    if (row.accessJson !== null) {
      if (
        encodeSettings(settings, scope).recordJson !== row.recordJson ||
        (!settings.migration && !settings.applicationAccess)
      )
        throw new PermissionStorageInvalidError();
    } else if (settings.migration || settings.migratedFrom === 'application-access-v1') {
      throw new PermissionStorageInvalidError();
    }
    for (const grant of Object.values(settings.applicationAccess?.grants ?? {})) {
      if ((grant.revoked && grant.mode !== 'read-only') || (grant.revision ?? 0) > row.revision)
        throw new PermissionStorageInvalidError();
    }
    return settings;
  } catch {
    // Do not include the source JSON or validation input in diagnostics.
    throw new PermissionStorageInvalidError();
  }
}

export function decodeRule(
  row: { id: string; agentId: string | null; recordJson: string },
  owner: string,
) {
  try {
    const rule = PermissionRuleSchema.parse(JSON.parse(row.recordJson));
    if (row.id !== permissionId(owner, `rule:${rule.id}`) || row.agentId !== rule.agentId)
      throw new PermissionStorageInvalidError();
    return rule;
  } catch {
    throw new PermissionStorageInvalidError();
  }
}

/** Keep the legacy execution field writable on rollback without losing new audit detail. */
export function encodeAudit({ accessMode, risks, ...record }: PermissionAuditRecord) {
  const legacyRisks = risks?.filter((risk) => risk !== 'overwrite');
  return {
    recordJson: JSON.stringify({ ...record, risks: legacyRisks }),
    accessJson:
      accessMode || risks?.includes('overwrite') ? JSON.stringify({ accessMode, risks }) : null,
  };
}

export function decodeAudit(row: { recordJson: string; accessJson: string | null }) {
  const record = PermissionAuditRecordSchema.parse(JSON.parse(row.recordJson));
  if (!row.accessJson) return record;
  const detail = PermissionAuditRecordSchema.pick({ accessMode: true, risks: true }).parse(
    JSON.parse(row.accessJson),
  );
  return { ...record, ...detail };
}
