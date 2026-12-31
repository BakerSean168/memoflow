import { withPermissionStorage } from '../infrastructure/adapters/permission-storage-error';

import type { PrismaClient } from '@memoflow/database';
import {
  PermissionAuditRecordSchema,
  PermissionRuleSchema,
  type PermissionAuditRecord,
  type PermissionRule,
  type PermissionSettings,
} from '@memoflow/ai-contracts';
import {
  PermissionRevisionConflictError,
  type PermissionRepository,
} from './permission.repository';
import {
  encodeAudit,
  decodeAudit,
  decodeRule,
  decodeSettings,
  encodeSettings,
  permissionId as id,
} from './permission-storage';

/** Cloud owner-scoped policy; Desktop local rules are deliberately not uploaded. */
export class PermissionPrismaRepository implements PermissionRepository {
  readonly scope = 'cloud' as const;
  constructor(
    private readonly db: Pick<
      PrismaClient,
      '$transaction' | 'aiPermissionSetting' | 'aiPermissionRule' | 'aiPermissionAudit'
    >,
  ) {}

  async getSettings(owner: string): Promise<PermissionSettings | null> {
    return withPermissionStorage(async () => {
      const rows = await this.db.aiPermissionSetting.findMany({
        where: { identityId: owner },
        take: 2,
      });
      return decodeSettings(rows, owner, this.scope);
    });
  }

  async saveSettings(
    owner: string,
    input: PermissionSettings,
    importRules: readonly PermissionRule[] = [],
  ): Promise<void> {
    const data = encodeSettings(input, this.scope);
    const key = { id: id(owner, 'settings'), identityId: owner };
    await withPermissionStorage(() =>
      this.db.$transaction(async (tx) => {
        const result =
          data.revision === 1
            ? await tx.aiPermissionSetting.createMany({
                data: { ...key, ...data },
                skipDuplicates: true,
              })
            : await tx.aiPermissionSetting.updateMany({
                where: {
                  ...key,
                  revision: data.revision - 1,
                  ...(data.accessJson === null && { accessJson: null }),
                },
                data,
              });
        if (result.count !== 1) throw new PermissionRevisionConflictError();
        for (const rule of importRules) await this.writeRule(tx, owner, rule);
      }),
    );
  }

  async listRules(owner: string): Promise<PermissionRule[]> {
    return withPermissionStorage(async () => {
      const rows = await this.db.aiPermissionRule.findMany({
        where: { identityId: owner },
        orderBy: { id: 'asc' },
      });
      return rows.map((row) => decodeRule(row, owner));
    });
  }
  async saveRule(owner: string, input: PermissionRule): Promise<void> {
    await this.writeRule(this.db, owner, input);
  }
  private async writeRule(
    db: Pick<PrismaClient, 'aiPermissionRule'>,
    owner: string,
    input: PermissionRule,
  ) {
    const rule = PermissionRuleSchema.parse(input);
    const data = { agentId: rule.agentId, recordJson: JSON.stringify(rule) };
    const key = { id: id(owner, `rule:${rule.id}`), identityId: owner };
    await db.aiPermissionRule.upsert({
      where: key,
      create: { ...key, ...data },
      update: data,
    });
  }
  async removeRule(owner: string, ruleId: string): Promise<void> {
    await this.db.aiPermissionRule.deleteMany({
      where: { identityId: owner, id: id(owner, `rule:${ruleId}`) },
    });
  }
  async appendAudit(owner: string, input: PermissionAuditRecord): Promise<void> {
    return withPermissionStorage(async () => {
      const record = PermissionAuditRecordSchema.parse(input);
      await this.db.aiPermissionAudit.create({
        data: {
          id: id(owner, `audit:${record.id}`),
          identityId: owner,
          occurredAt: new Date(record.occurredAt),
          ...encodeAudit(record),
        },
      });
    });
  }
  async updateAuditExecution(
    owner: string,
    auditId: string,
    execution: PermissionAuditRecord['execution'],
  ): Promise<void> {
    return withPermissionStorage(async () => {
      const where = { id: id(owner, `audit:${auditId}`), identityId: owner };
      const row = await this.db.aiPermissionAudit.findFirst({ where });
      if (!row) return;
      const record = PermissionAuditRecordSchema.parse({
        ...JSON.parse(row.recordJson),
        execution,
      });
      await this.db.aiPermissionAudit.updateMany({
        where,
        data: { recordJson: JSON.stringify(record) },
      });
    });
  }
  async listAudit(owner: string, limit = 100): Promise<PermissionAuditRecord[]> {
    const rows = await this.db.aiPermissionAudit.findMany({
      where: { identityId: owner },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: Math.max(1, Math.min(500, Math.floor(limit))),
    });
    return rows.map(decodeAudit);
  }
}
