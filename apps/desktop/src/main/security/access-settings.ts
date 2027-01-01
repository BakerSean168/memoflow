/**
 * Apps & Permissions settings service (#1993).
 *
 * The trusted settings channel behind the renderer's `LocalAgentClient`. It is
 * the single place that reads and mutates the Profile's stored business
 * permission policy (`PermissionLocalRepository`), so the settings surface
 * never keeps a second policy of its own:
 *
 * - `snapshot` / `settings` / `revoke` / `conversation` map to the existing
 *   `PermissionCommand` contract and run against the real repository.
 * - `application_access` is adapted to `selectApplicationAccess`, keeping the
 *   optimistic-concurrency revision check and the legacy rollback guards.
 * - `externalBusinessAllowed` is the Profile-scoped MCP service switch. Turning
 *   it off blocks outside MCP sessions from business tools on discovery and on
 *   every call while built-in T3 threads keep working. The switch never touches
 *   the T3 runtime itself.
 */
import {
  PermissionCommandSchema,
  PermissionSettingsSchema,
  type LocalGatewayAuditRecord,
  type LocalApplicationAccessOverview,
  type LocalApplicationAccessRow,
  type PermissionAuditRecord,
  type PermissionCommand,
  type PermissionSnapshot,
} from '@memoflow/ai-contracts';
import {
  PermissionLocalRepository,
  migrateLegacyPermissions,
  resolveApplicationAccess,
  selectApplicationAccess,
  selectDefaultBuiltInAccess,
} from '@memoflow/ai';
import type { IElectronDatabase } from '@memoflow/desktop-contracts';

/** External business access switch, stored per Profile identity. */
export interface ExternalBusinessAccessSwitch {
  isAllowed(owner: string): Promise<boolean>;
  setAllowed(owner: string, allowed: boolean): Promise<void>;
}

const switchTable = 'ai_permission_service_local';

/**
 * Local-only switch table, deliberately outside PowerSync's upload queue and
 * outside the strict permission settings row (so turning it off never bumps the
 * policy revision or affects a downgraded client's rollback view).
 */
export class LocalExternalBusinessAccessSwitch implements ExternalBusinessAccessSwitch {
  private ready?: Promise<void>;
  constructor(private readonly db: IElectronDatabase) {}

  private ensure() {
    this.ready ??= Promise.resolve()
      .then(() =>
        this.db.execute(
          `CREATE TABLE IF NOT EXISTS ${switchTable} (
            identity_id TEXT PRIMARY KEY,
            external_business_allowed INTEGER NOT NULL,
            updated_at TEXT NOT NULL
          )`,
        ),
      )
      .then(() => undefined)
      .catch((error: unknown) => {
        this.ready = undefined;
        throw error;
      });
    return this.ready;
  }

  async isAllowed(owner: string): Promise<boolean> {
    await this.ensure();
    const row = await this.db.getOptional<{ external_business_allowed: number }>(
      `SELECT external_business_allowed FROM ${switchTable} WHERE identity_id = ?`,
      [owner],
    );
    // Default on: the local T3 MCP endpoint accepts external sessions out of the box.
    return row ? row.external_business_allowed === 1 : true;
  }

  async setAllowed(owner: string, allowed: boolean): Promise<void> {
    await this.ensure();
    await this.db.execute(
      `INSERT INTO ${switchTable} (identity_id, external_business_allowed, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(identity_id) DO UPDATE SET
         external_business_allowed = excluded.external_business_allowed,
         updated_at = excluded.updated_at`,
      [owner, allowed ? 1 : 0, new Date().toISOString()],
    );
  }
}

const MAX_AUDIT_ROWS = 200;

export interface AccessSettingsServiceOptions {
  readonly db: IElectronDatabase;
  readonly identityId: string;
  readonly externalBusiness: ExternalBusinessAccessSwitch;
  /** Raw local gateway audit rows for the Profile, when the host records them. */
  readonly listGatewayAudit?: (limit?: number) => Promise<LocalGatewayAuditRecord[]>;
}

export function createAccessSettingsService(options: AccessSettingsServiceOptions) {
  const { db, identityId, externalBusiness } = options;
  const repository = new PermissionLocalRepository(db);

  async function readSnapshot(): Promise<PermissionSnapshot> {
    const settings = await migrateLegacyPermissions(repository, identityId);
    const [rules, audit] = await Promise.all([
      repository.listRules(identityId),
      repository.listAudit(identityId, MAX_AUDIT_ROWS),
    ]);
    return { settings, rules, audit };
  }

  async function applyCommand(command: PermissionCommand): Promise<PermissionSnapshot> {
    const parsed = PermissionCommandSchema.parse(command);
    switch (parsed.action) {
      case 'snapshot':
        break;
      case 'settings': {
        // `saveSettings` replaces exactly the preceding revision. The command's
        // settings object already carries the client's expected revision; a
        // stale value is rejected by the repository (optimistic concurrency).
        await repository.saveSettings(identityId, parsed.settings);
        break;
      }
      case 'revoke': {
        await repository.removeRule(identityId, parsed.ruleId);
        break;
      }
      case 'conversation': {
        const current = await migrateLegacyPermissions(repository, identityId);
        const agentPresets = { ...current.agentPresets };
        if (parsed.preset === null) delete agentPresets[parsed.conversationId];
        else agentPresets[parsed.conversationId] = parsed.preset;
        await repository.saveSettings(
          identityId,
          PermissionSettingsSchema.parse({
            ...current,
            revision: current.revision + 1,
            agentPresets,
          }),
        );
        break;
      }
      case 'application_access': {
        await selectApplicationAccess(
          repository,
          identityId,
          parsed.applicationId,
          parsed.mode,
          parsed.expectedRevision,
        );
        break;
      }
      case 'default_access': {
        await selectDefaultBuiltInAccess(
          repository,
          identityId,
          parsed.mode,
          parsed.expectedRevision,
        );
        break;
      }
    }
    return readSnapshot();
  }

  /**
   * Connected applications overview: built-in agents, outside T3 sessions and
   * hosted credentials, each with the mode the policy actually resolves. Rows
   * come from stored grants plus the latest audit rows; two rows that share a
   * display name stay separate because their application id differs.
   */
  async function readOverview(): Promise<LocalApplicationAccessOverview> {
    const [settings, audit] = await Promise.all([
      repository.getSettings(identityId),
      repository.listAudit(identityId, MAX_AUDIT_ROWS),
    ]);
    const grants = settings?.applicationAccess?.grants ?? {};
    const rows = new Map<string, LocalApplicationAccessRow>();
    const lastAccess = new Map<string, number>();
    for (const record of audit) {
      const applicationId = applicationIdForAudit(record);
      if (!applicationId) continue;
      const previous = lastAccess.get(applicationId) ?? 0;
      if (record.occurredAt > previous) lastAccess.set(applicationId, record.occurredAt);
    }
    for (const applicationId of Object.keys(grants)) {
      const grant = grants[applicationId]!;
      const resolved = resolveApplicationAccess(settings, {
        applicationId,
        agentId: agentIdForApplication(applicationId),
      });
      rows.set(
        applicationId,
        buildRow(applicationId, grant.mode, resolved.accessMode ?? null, {
          revoked: grant.revoked === true,
          lastAccessedAt: lastAccess.get(applicationId) ?? null,
        }),
      );
    }
    // Applications that only appear in the audit log still deserve a row so the
    // user can see (and adjust) the identity that was recently used.
    for (const applicationId of lastAccess.keys()) {
      if (rows.has(applicationId)) continue;
      const resolved = resolveApplicationAccess(settings, {
        applicationId,
        agentId: agentIdForApplication(applicationId),
      });
      rows.set(
        applicationId,
        buildRow(applicationId, null, resolved.accessMode ?? null, {
          revoked: false,
          lastAccessedAt: lastAccess.get(applicationId) ?? null,
        }),
      );
    }
    return {
      applications: [...rows.values()].sort(compareRows),
      defaultBuiltInMode: settings?.applicationAccess?.defaultBuiltInMode ?? null,
      newBuiltInDefault: 'auto',
      revision: settings?.revision ?? 1,
      policyScope: settings?.migration?.scope ?? 'profile',
      localOnly: true,
    };
  }

  return {
    /** The snapshot every settings page reads. */
    readSnapshot,
    /** Connected applications with their real effective mode. */
    readOverview,
    /** Execute one trusted permission command and return the fresh snapshot. */
    executeCommand: applyCommand,
    /** Whether outside MCP sessions may use business tools in this Profile. */
    externalBusinessAllowed: () => externalBusiness.isAllowed(identityId),
    /** Turn the Profile's external business access on or off. */
    setExternalBusinessAllowed: (allowed: boolean) =>
      externalBusiness.setAllowed(identityId, allowed),
    /** Stored settings without writing a migration just to display rows. */
    readStoredSettings: () => repository.getSettings(identityId),
    /** Permission audit rows for the settings activity log. */
    readAudit: async (limit?: number): Promise<PermissionAuditRecord[]> =>
      repository.listAudit(identityId, Math.min(limit ?? MAX_AUDIT_ROWS, MAX_AUDIT_ROWS)),
    /** Effective grant view for one application identity, matching authorize(). */
    effectiveAccess: async (applicationId: string, agentId: string) =>
      resolveApplicationAccess(await repository.getSettings(identityId), {
        applicationId,
        agentId,
      }),
    listGatewayAudit: options.listGatewayAudit,
  };
}

export type AccessSettingsService = ReturnType<typeof createAccessSettingsService>;

/** Recover the application identity an audit row was recorded for. */
function applicationIdForAudit(record: PermissionAuditRecord): string | null {
  // `external-mcp:<sessionId>` for T3 sessions and hosted credentials; plain
  // `agentId` for built-in T3 agents. The audit row never stores the raw
  // application id, so the prefix is the only stable mapping.
  if (!record.agentId) return null;
  if (record.agentId.startsWith('external-mcp:')) {
    const id = record.agentId.slice('external-mcp:'.length);
    return record.conversationId?.startsWith('external:') ? `t3-session:${id}` : `gateway:${id}`;
  }
  return `t3:${record.agentId}`;
}

/** The legacy agent id a grant is keyed by for an application identity. */
function agentIdForApplication(applicationId: string): string {
  if (applicationId.startsWith('t3-session:'))
    return `external-mcp:${applicationId.slice('t3-session:'.length)}`;
  if (applicationId.startsWith('gateway:'))
    return `external-mcp:${applicationId.slice('gateway:'.length)}`;
  if (applicationId.startsWith('t3:')) return applicationId.slice(3);
  return 'application';
}

function buildRow(
  applicationId: string,
  grantMode: LocalApplicationAccessRow['mode'],
  effectiveMode: LocalApplicationAccessRow['effectiveMode'],
  extra: { revoked: boolean; lastAccessedAt: number | null },
): LocalApplicationAccessRow {
  const source: LocalApplicationAccessRow['source'] = applicationId.startsWith('t3-session:')
    ? 'external-session'
    : applicationId.startsWith('gateway:')
      ? 'hosted'
      : 'built-in';
  const rawName = applicationId.replace(/^(t3-session|gateway|t3):/, '');
  return {
    applicationId,
    source,
    name: rawName.slice(0, 200) || applicationId,
    mode: grantMode,
    effectiveMode,
    revoked: extra.revoked,
    adjustable: source !== 'hosted',
    lastAccessedAt: extra.lastAccessedAt,
    expiresAt: null,
  };
}

function compareRows(a: LocalApplicationAccessRow, b: LocalApplicationAccessRow): number {
  if (a.source !== b.source) return a.source.localeCompare(b.source);
  return (b.lastAccessedAt ?? 0) - (a.lastAccessedAt ?? 0) || a.name.localeCompare(b.name);
}
