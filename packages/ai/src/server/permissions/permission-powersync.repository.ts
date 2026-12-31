import { withPermissionStorage } from '../infrastructure/adapters/permission-storage-error';
import { randomUUID } from 'node:crypto';
import {
  LocalAgentConnectionSchema,
  PermissionAuditRecordSchema,
  PermissionRuleSchema,
  type PermissionAuditRecord,
  type PermissionRule,
  type PermissionSettings,
} from '@memoflow/ai-contracts';
import type { IElectronDatabase, IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import {
  PermissionStorageInvalidError,
  PermissionRevisionConflictError,
  type PermissionRepository,
} from './permission.repository';
import {
  encodeAudit,
  decodeAudit,
  decodeRule,
  decodeSettings,
  encodeSettings,
  permissionId as stableId,
} from './permission-storage';

export class PermissionPowerSyncRepository implements PermissionRepository {
  readonly scope = 'profile' as const;
  constructor(
    protected readonly db: IElectronDatabase,
    private readonly localOnly = false,
  ) {}

  private get settingsTable() {
    return this.localOnly ? 'ai_permission_settings_local' : 'ai_permission_settings';
  }
  private get rulesTable() {
    return this.localOnly ? 'ai_permission_rules_local' : 'ai_permission_rules';
  }
  private get auditTable() {
    return this.localOnly ? 'ai_permission_audit_local' : 'ai_permission_audit';
  }
  private ready?: Promise<void>;
  private ensureLocalTables(): Promise<void> {
    if (!this.localOnly) return Promise.resolve();
    this.ready ??= Promise.resolve()
      .then(() =>
        this.db.execute(`CREATE TABLE IF NOT EXISTS ai_permission_settings_local (
        id TEXT PRIMARY KEY, identity_id TEXT NOT NULL, revision INTEGER NOT NULL,
        record_json TEXT NOT NULL, access_json TEXT, updated_at TEXT NOT NULL
      )`),
      )
      .then(() =>
        this.db.execute(`CREATE TABLE IF NOT EXISTS ai_permission_rules_local (
        id TEXT PRIMARY KEY, identity_id TEXT NOT NULL, agent_id TEXT,
        record_json TEXT NOT NULL, updated_at TEXT NOT NULL
      )`),
      )
      .then(() =>
        this.db.execute(`CREATE INDEX IF NOT EXISTS ai_permission_rules_local_identity_idx
        ON ai_permission_rules_local(identity_id, agent_id)`),
      )
      .then(() =>
        this.db.execute(`CREATE TABLE IF NOT EXISTS ai_permission_audit_local (
        id TEXT PRIMARY KEY, identity_id TEXT NOT NULL, occurred_at TEXT NOT NULL,
        record_json TEXT NOT NULL, access_json TEXT
      )`),
      )
      .then(() =>
        this.db.execute(`CREATE INDEX IF NOT EXISTS ai_permission_audit_local_identity_idx
        ON ai_permission_audit_local(identity_id, occurred_at)`),
      )
      .then(() =>
        this.db.writeTransaction(async (tx) => {
          for (const table of [this.settingsTable, this.auditTable]) {
            const columns = await tx.getAll<{ name: string }>(`PRAGMA table_info(${table})`);
            if (!columns.some(({ name }) => name === 'access_json'))
              await tx.execute(`ALTER TABLE ${table} ADD COLUMN access_json TEXT`);
          }
        }),
      )
      .catch((error: unknown) => {
        this.ready = undefined;
        throw error;
      });
    return this.ready;
  }

  async legacyAgents(owner: string) {
    const rows = await this.db.getAll<{ id: string; record_json: string }>(
      'SELECT id, record_json FROM ai_local_agent_connections WHERE identity_id = ?',
      [owner],
    );
    return rows.map((row) => {
      try {
        const agent = LocalAgentConnectionSchema.parse(JSON.parse(row.record_json));
        if (agent.id !== row.id) throw new PermissionStorageInvalidError();
        return { agentId: agent.id, writeScopes: agent.enabled ? agent.writeScopes : [] };
      } catch {
        throw new PermissionStorageInvalidError();
      }
    });
  }

  async getSettings(owner: string): Promise<PermissionSettings | null> {
    return withPermissionStorage(async () => {
      await this.ensureLocalTables();
      const rows = await this.db.getAll<{
        id: string;
        revision: number;
        recordJson: string;
        accessJson: string | null;
      }>(
        `SELECT id, revision, record_json AS recordJson, access_json AS accessJson
         FROM ${this.settingsTable} WHERE identity_id = ? LIMIT 2`,
        [owner],
      );
      return decodeSettings(rows, owner, this.scope);
    });
  }

  async saveSettings(
    owner: string,
    input: PermissionSettings,
    importRules: readonly PermissionRule[] = [],
  ): Promise<void> {
    await this.ensureLocalTables();
    const { revision, recordJson, accessJson } = encodeSettings(input, this.scope);
    const values = [
      revision,
      recordJson,
      accessJson,
      new Date().toISOString(),
      stableId(owner, 'settings'),
      owner,
    ];
    await this.db.writeTransaction(async (tx) => {
      const result =
        revision === 1
          ? await tx.execute(
              `INSERT INTO ${this.settingsTable} (revision, record_json, access_json, updated_at, id, identity_id)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
              values,
            )
          : await tx.execute(
              `UPDATE ${this.settingsTable} SET revision = ?, record_json = ?, access_json = ?, updated_at = ?
           WHERE id = ? AND identity_id = ? AND revision = ? AND (access_json IS NULL OR ? IS NOT NULL)`,
              [...values, revision - 1, accessJson],
            );
      if (result.rowsAffected !== 1) throw new PermissionRevisionConflictError();
      for (const rule of importRules) await this.writeRule(tx, owner, rule);
    });
  }

  async listRules(owner: string): Promise<PermissionRule[]> {
    return withPermissionStorage(async () => {
      await this.ensureLocalTables();
      const rows = await this.db.getAll<{ id: string; agentId: string | null; recordJson: string }>(
        `SELECT id, agent_id AS agentId, record_json AS recordJson FROM ${this.rulesTable} WHERE identity_id = ? ORDER BY id`,
        [owner],
      );
      return rows.map((row) => decodeRule(row, owner));
    });
  }

  async saveRule(owner: string, input: PermissionRule): Promise<void> {
    await this.ensureLocalTables();
    await this.db.writeTransaction((tx) => this.writeRule(tx, owner, input));
  }

  private async writeRule(tx: IElectronDatabaseTransaction, owner: string, input: PermissionRule) {
    const rule = PermissionRuleSchema.parse(input);
    await tx.execute(
      `INSERT INTO ${this.rulesTable} (id, identity_id, agent_id, record_json, updated_at)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
       agent_id = excluded.agent_id, record_json = excluded.record_json, updated_at = excluded.updated_at
       WHERE ${this.rulesTable}.identity_id = excluded.identity_id`,
      [
        stableId(owner, `rule:${rule.id}`),
        owner,
        rule.agentId,
        JSON.stringify(rule),
        new Date().toISOString(),
      ],
    );
  }

  async removeRule(owner: string, ruleId: string): Promise<void> {
    await this.ensureLocalTables();
    await this.db.execute(`DELETE FROM ${this.rulesTable} WHERE id = ? AND identity_id = ?`, [
      stableId(owner, `rule:${ruleId}`),
      owner,
    ]);
  }

  async appendAudit(owner: string, input: PermissionAuditRecord): Promise<void> {
    return withPermissionStorage(async () => {
      await this.ensureLocalTables();
      const record = PermissionAuditRecordSchema.parse(input);
      const data = encodeAudit(record);
      await this.db.execute(
        `INSERT INTO ${this.auditTable} (id, identity_id, occurred_at, record_json, access_json)
       VALUES (?, ?, ?, ?, ?)`,
        [
          stableId(owner, `audit:${record.id || randomUUID()}`),
          owner,
          new Date(record.occurredAt).toISOString(),
          data.recordJson,
          data.accessJson,
        ],
      );
    });
  }

  async updateAuditExecution(
    owner: string,
    auditId: string,
    execution: PermissionAuditRecord['execution'],
  ): Promise<void> {
    return withPermissionStorage(async () => {
      await this.ensureLocalTables();
      const row = await this.db.getOptional<{ record_json: string }>(
        `SELECT record_json FROM ${this.auditTable} WHERE id = ? AND identity_id = ?`,
        [stableId(owner, `audit:${auditId}`), owner],
      );
      if (!row) return;
      const record = PermissionAuditRecordSchema.parse({
        ...JSON.parse(row.record_json),
        execution,
      });
      await this.db.execute(
        `UPDATE ${this.auditTable} SET record_json = ? WHERE id = ? AND identity_id = ?`,
        [JSON.stringify(record), stableId(owner, `audit:${auditId}`), owner],
      );
    });
  }

  async listAudit(owner: string, limit = 100): Promise<PermissionAuditRecord[]> {
    await this.ensureLocalTables();
    const rows = await this.db.getAll<{ recordJson: string; accessJson: string | null }>(
      `SELECT record_json AS recordJson, access_json AS accessJson FROM ${this.auditTable} WHERE identity_id = ? ORDER BY occurred_at DESC, id DESC LIMIT ?`,
      [owner, Math.max(1, Math.min(500, Math.floor(limit)))],
    );
    return rows.map(decodeAudit);
  }
}

/** Desktop permission policy storage stays outside PowerSync's upload queue. */
export class PermissionLocalRepository extends PermissionPowerSyncRepository {
  constructor(db: IElectronDatabase) {
    super(db, true);
  }
}
