import {
  PermissionObjectSchema,
  PermissionSettingsSchema,
  type BusinessAccessMode,
  type PermissionRule,
  type PermissionSettings,
} from '@memoflow/ai-contracts';
import {
  PermissionRevisionConflictError,
  type PermissionRepository,
} from './permission.repository';
import { migrateLegacyPermissionSettings } from './permission-policy';

export interface LegacyPermissionAgent {
  agentId: string;
  writeScopes: readonly string[];
}

/** Only identity provisioning can supply new-identity evidence. An empty table is insufficient. */
export async function migrateLegacyPermissions(
  repository: PermissionRepository,
  owner: string,
  agents?: readonly LegacyPermissionAgent[],
  evidence?: 'new-identity',
): Promise<PermissionSettings> {
  const current = await repository.getSettings(owner);
  if (current?.migration) return current;
  const connections = agents ?? (await repository.legacyAgents?.(owner)) ?? [];
  const existing = await repository.listRules(owner);
  const fresh =
    evidence === 'new-identity' &&
    !current &&
    !connections.length &&
    !existing.length &&
    !(await repository.listAudit(owner, 1)).length;
  const sourceRevision = current?.revision ?? 0;
  const settings = PermissionSettingsSchema.parse({
    ...(current ?? {
      migratedFrom: connections.length ? 'legacy-write-scopes-v2' : 'implicit-default-v1',
    }),
    revision: sourceRevision + 1,
    migration: {
      version: 1,
      scope: repository.scope,
      sourceRevision,
      origin: current
        ? 'stored'
        : connections.length
          ? 'legacy-scopes'
          : fresh
            ? 'new-identity'
            : 'implicit',
    },
  });
  const rules: PermissionRule[] = connections.flatMap(
    (agent) => migrateLegacyPermissionSettings(agent).rules,
  );
  // A legacy read_only preset denies every write, but needs explicit read restrictions too.
  if (settings.preset === 'custom' || Object.values(settings.agentPresets).includes('custom')) {
    for (const object of PermissionObjectSchema.options) {
      const effect = settings.customMatrix?.[object]?.read;
      if (effect === 'deny' || effect === 'ask') {
        const targets =
          settings.preset === 'custom'
            ? [null]
            : Object.keys(settings.agentPresets).filter(
                (key) => settings.agentPresets[key] === 'custom',
              );
        for (const agentId of targets)
          rules.push({
            id: `!rollback:${JSON.stringify(agentId)}:${object}:read:${effect}`,
            agentId,
            object,
            action: 'read',
            effect,
            source: 'migration',
          });
      }
    }
  }
  try {
    await repository.saveSettings(owner, settings, rules);
    return settings;
  } catch (error) {
    if (!(error instanceof PermissionRevisionConflictError)) throw error;
    // Another process may have completed the same upgrade. Never replay a stale snapshot.
    const winner = await repository.getSettings(owner);
    if (!winner?.migration) throw error;
    return winner;
  }
}

/** Trusted settings channel only. Revocation must never fall back to legacy full_auto. */
export async function selectApplicationAccess(
  repository: PermissionRepository,
  owner: string,
  applicationId: string,
  mode: BusinessAccessMode | null,
  expectedRevision: number,
): Promise<PermissionSettings> {
  const current = await migrateLegacyPermissions(repository, owner);
  if (current.revision !== expectedRevision) throw new PermissionRevisionConflictError();
  const revision = current.revision + 1;
  const settings = PermissionSettingsSchema.parse({
    ...current,
    revision,
    applicationAccess: {
      version: 1,
      grants: {
        ...current.applicationAccess?.grants,
        [applicationId]: {
          mode: mode ?? 'read-only',
          selectedAt: Date.now(),
          revision,
          ...(mode === null && { revoked: true }),
        },
      },
    },
  });
  // Downgraded clients only understand agent rules. Mirror revoked reads there
  // in the same transaction. Retire only these guards on explicit re-approval.
  const guards: PermissionRule[] = [];
  if (mode === null || current.applicationAccess?.grants[applicationId]?.revoked) {
    const agentId = applicationId.startsWith('t3:')
      ? applicationId.slice(3)
      : applicationId.startsWith('t3-session:')
        ? 'external-mcp:' + applicationId.slice('t3-session:'.length)
        : applicationId.startsWith('gateway:')
          ? 'external-mcp:' + applicationId.slice(8)
          : undefined;
    if (!agentId) throw new Error('Missing legacy application identity');
    for (const object of PermissionObjectSchema.options) {
      guards.push({
        id: `!revoked:${applicationId}:${object}`,
        agentId,
        object,
        action: 'read',
        effect: 'deny',
        source: 'migration',
        ...(mode !== null && { expiresAt: 0 }),
      });
    }
  }
  await repository.saveSettings(owner, settings, guards);
  return settings;
}
