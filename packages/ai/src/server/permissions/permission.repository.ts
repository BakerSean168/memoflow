import type {
  PermissionAuditRecord,
  PermissionRule,
  PermissionSettings,
} from '@memoflow/ai-contracts';

export interface PermissionRepository {
  readonly scope: 'profile' | 'cloud';
  legacyAgents?(owner: string): Promise<{ agentId: string; writeScopes: string[] }[]>;
  getSettings(owner: string): Promise<PermissionSettings | null>;
  /** Revision 1 inserts. Later writes must replace exactly the preceding revision. */
  saveSettings(
    owner: string,
    settings: PermissionSettings,
    importRules?: readonly PermissionRule[],
  ): Promise<void>;
  listRules(owner: string): Promise<PermissionRule[]>;
  saveRule(owner: string, rule: PermissionRule): Promise<void>;
  removeRule(owner: string, ruleId: string): Promise<void>;
  appendAudit(owner: string, record: PermissionAuditRecord): Promise<void>;
  updateAuditExecution(
    owner: string,
    auditId: string,
    execution: PermissionAuditRecord['execution'],
  ): Promise<void>;
  listAudit(owner: string, limit?: number): Promise<PermissionAuditRecord[]>;
}

/** The permission schema is not available on this server deployment yet. */
export class PermissionStorageUnavailableError extends Error {
  constructor() {
    super('Permission storage is unavailable');
    this.name = 'PermissionStorageUnavailableError';
  }
}

export class PermissionRevisionConflictError extends Error {
  constructor() {
    super('Permission settings changed. Reload and retry.');
    this.name = 'PermissionRevisionConflictError';
  }
}

export class PermissionStorageInvalidError extends Error {
  constructor() {
    super('Invalid permission data. Restore or repair the permission settings before retrying.');
    this.name = 'PermissionStorageInvalidError';
  }
}
