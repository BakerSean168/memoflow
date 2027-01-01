import { migrateLegacyPermissions } from './permission-migration';
import { randomUUID } from 'node:crypto';
import type {
  PermissionAuditRecord,
  PermissionPreset,
  PermissionSettings,
} from '@memoflow/ai-contracts';
import { evaluatePermission, type PermissionRule } from './permission-policy';
import {
  PermissionStorageUnavailableError,
  type PermissionRepository,
} from './permission.repository';

export interface AuthorizeInput {
  owner: string;
  /** Stable, namespaced application identity supplied by a trusted adapter. */
  applicationId?: string;
  overwritesExistingContent?: boolean;
  requestId?: string;
  runId?: string;
  agentId: string;
  conversationId?: string | null;
  operationId: string;
  conversationPreset?: PermissionPreset;
  conversationRules?: readonly PermissionRule[];
  now?: number;
  /** Objects this single call affects; forwarded to the dynamic bulk-risk check. */
  itemCount?: number;
  /** Per-call bulk threshold override; defaults to the user's permission setting. */
  bulkThreshold?: number;
  ask?: (auditId: string) => Promise<'allow' | 'deny' | 'timeout' | 'unavailable' | 'invalidated'>;
  /**
   * The caller holds a credential the user issued with the write scope that
   * covers this registered operation (a scoped PAT). Issuing that scope is the
   * user's pre-authorization, so a preset `ask` resolves to `allow`. Explicit
   * denies, the read-only preset and unregistered operations are untouched.
   */
  preAuthorizedWrite?: boolean;
  /** A trusted host can require a prompt even when business policy would allow the call. */
  hostApproval?: 'write' | 'sensitive';
  /** An outside T3 session cannot inherit automatic writes from a legacy owner preset. */
  requireApplicationGrant?: boolean;
  /**
   * Composite-operation identity (gateway, tool, owner snapshot, plan digest)
   * recorded on the audit row and matched against scoped gateway rules.
   */
  gatewayOperation?: string;
}

/**
 * Legacy per-agent / conversation preset a gateway-scoped rule can tighten
 * ordinary calls to. A rule recorded for one gateway operation identity never
 * widens to another operation, so an ordinary call sharing the same object and
 * action must ask for confirmation while such a rule exists.
 */
export function effectiveRestrictions(
  input: Pick<AuthorizeInput, 'conversationPreset' | 'gatewayOperation'>,
  rules: readonly PermissionRule[],
): (PermissionPreset | undefined)[] {
  const restrictions: (PermissionPreset | undefined)[] = [input.conversationPreset];
  if (input.gatewayOperation === undefined && rules.some((rule) => rule.gateway))
    restrictions.push('confirm_each');
  return restrictions;
}

/** Resolve the same stored grant for discovery and execution, without writing during discovery. */
export function resolveApplicationAccess(
  settings: PermissionSettings | null,
  { applicationId, agentId }: Pick<AuthorizeInput, 'applicationId' | 'agentId'>,
) {
  const grants = settings?.applicationAccess?.grants;
  const grant =
    grants && applicationId && Object.prototype.hasOwnProperty.call(grants, applicationId)
      ? grants[applicationId]
      : undefined;
  const fresh = settings?.migration?.origin === 'new-identity';
  const builtIn = Boolean(applicationId?.startsWith('t3:'));
  // A stored built-in default (#1993) only fills the gap where no explicit
  // grant exists; an explicit grant always wins so a default never raises it.
  const defaultBuiltInMode = builtIn ? settings?.applicationAccess?.defaultBuiltInMode : undefined;
  const accessMode =
    grant?.mode ?? defaultBuiltInMode ?? (fresh ? (builtIn ? 'auto' : 'read-only') : undefined);
  const agentPreset =
    settings && Object.prototype.hasOwnProperty.call(settings.agentPresets, agentId)
      ? settings.agentPresets[agentId]
      : undefined;
  return { grant, accessMode, agentPreset };
}

export async function authorize(
  repository: PermissionRepository,
  input: AuthorizeInput,
): Promise<PermissionAuditRecord> {
  async function readPolicy() {
    let settings: PermissionSettings | null = null;
    let rules: PermissionRule[] = [];
    let storageUnavailable = false;
    try {
      settings = await migrateLegacyPermissions(repository, input.owner);
      rules = await repository.listRules(input.owner);
    } catch (error) {
      if (!(error instanceof PermissionStorageUnavailableError)) throw error;
      storageUnavailable = true;
    }
    // One MemoFlow business policy for every Agent. Native permission modes stay provider-owned.
    const preset = (settings?.preset ?? 'confirm_each') as PermissionPreset;
    const { grant, accessMode, agentPreset } = resolveApplicationAccess(settings, input);
    const restrictions = [agentPreset, ...effectiveRestrictions(input, rules)];
    const result = evaluatePermission({
      accessMode,
      overwritesExistingContent: input.overwritesExistingContent,
      agentId: input.agentId,
      operationId: input.operationId,
      preset,
      restrictions,
      globalRules: rules.filter((rule) => rule.agentId === null),
      agentRules: rules.filter((rule) => rule.agentId === input.agentId),
      conversationRules: input.conversationRules,
      customMatrix: settings?.customMatrix,
      now: input.now,
      itemCount: input.itemCount,
      gatewayOperation: input.gatewayOperation,
      // The user's stored threshold is the default; a per-call value overrides
      // it, and evaluatePermission falls back to DEFAULT_BULK_THRESHOLD when
      // neither exists (settings written before the field existed).
      bulkThreshold: input.bulkThreshold ?? settings?.bulkThreshold,
    });
    if (grant?.revoked) result.decision = 'deny';
    const legacyConsent =
      !accessMode &&
      !restrictions.some((restriction) => restriction && restriction !== 'full_auto') &&
      (preset === 'confirm_each' || preset === 'on_demand') &&
      result.reason === 'preset' &&
      result.operation?.action !== 'read' &&
      result.operation?.action !== 'delete' &&
      !result.operation?.risks.length;
    return { result, storageUnavailable, accessMode, legacyConsent, revision: settings?.revision };
  }
  const initial = await readPolicy();
  const { accessMode, legacyConsent } = initial;
  let { result, storageUnavailable } = initial;
  const auditId = randomUUID();
  // Missing policy storage can never grant a data mutation, even a create.
  let decision =
    storageUnavailable && result.operation?.action !== 'read' ? 'deny' : result.decision;
  let decidedBy: PermissionAuditRecord['decidedBy'] =
    result.reason === 'preset'
      ? 'preset'
      : result.reason === 'permission_settings_locked' || result.reason === 'unregistered'
        ? 'system'
        : 'rule';
  if (storageUnavailable && result.operation?.action !== 'read') decidedBy = 'system';
  // A scoped credential pre-authorizes ordinary writes, but is never a fresh
  // human confirmation for irreversible deletion, bulk changes or sending.
  // Without an interactive approval channel these high-risk calls fail closed.
  if (decision === 'ask' && input.preAuthorizedWrite && legacyConsent) {
    decision = 'allow';
    decidedBy = 'preset';
  }
  const operation = result.operation;
  if (
    decision === 'allow' &&
    operation &&
    operation.action !== 'read' &&
    ((input.requireApplicationGrant && !accessMode) ||
      input.hostApproval === 'write' ||
      (input.hostApproval === 'sensitive' &&
        (operation.action === 'delete' || operation.risks.length > 0)))
  ) {
    decision = 'ask';
    decidedBy = 'system';
  }
  if (decision === 'ask' && input.ask) {
    const response = await input.ask(auditId);
    decision = response === 'allow' ? 'allow' : 'deny';
    decidedBy =
      response === 'timeout'
        ? 'timeout'
        : response === 'unavailable' || response === 'invalidated'
          ? 'system'
          : 'user';
    // Approval can outlive a grant. Re-evaluate current rules without asking twice.
    if (decision === 'allow') {
      const latest = await readPolicy();
      result = latest.result;
      storageUnavailable = latest.storageUnavailable;
      if (latest.accessMode !== accessMode || latest.revision !== initial.revision) {
        decision = 'deny';
        decidedBy = 'system';
      } else if (storageUnavailable || result.decision === 'deny') {
        decision = 'deny';
        decidedBy = storageUnavailable ? 'system' : result.ruleId ? 'rule' : 'preset';
      }
    }
  }
  const record = {
    id: auditId,
    ...(accessMode && { accessMode }),
    ...(input.requestId && { requestId: input.requestId }),
    ...(input.runId && { runId: input.runId }),
    occurredAt: input.now ?? Date.now(),
    agentId: input.agentId,
    conversationId: input.conversationId ?? null,
    operationId: input.operationId,
    object: result.operation?.object ?? null,
    action: result.operation?.action ?? null,
    decision,
    decidedBy,
    ruleId: result.ruleId ?? null,
    execution: 'not_started' as const,
    ...(input.itemCount === undefined ? {} : { itemCount: input.itemCount }),
    ...(input.gatewayOperation === undefined ? {} : { gatewayOperation: input.gatewayOperation }),
    ...(result.operation?.risks.length ? { risks: [...result.operation.risks] } : {}),
  } satisfies PermissionAuditRecord;
  try {
    await repository.appendAudit(input.owner, record);
  } catch (error) {
    if (!storageUnavailable && !(error instanceof PermissionStorageUnavailableError)) throw error;
    if (record.action !== 'read' && record.decision === 'allow') {
      return { ...record, decision: 'deny', decidedBy: 'system' };
    }
  }
  return record;
}

export async function executeAuthorized<T>(
  repository: PermissionRepository,
  input: AuthorizeInput,
  work: () => Promise<T>,
): Promise<T> {
  const audit = await authorize(repository, input);
  if (audit.decision !== 'allow')
    throw new PermissionDeniedError(audit.decision, audit.id, audit.decidedBy);
  try {
    const result = await work();
    try {
      await repository.updateAuditExecution(input.owner, audit.id, 'succeeded');
    } catch (error) {
      if (!(error instanceof PermissionStorageUnavailableError)) throw error;
    }
    return result;
  } catch (error) {
    try {
      await repository.updateAuditExecution(input.owner, audit.id, 'failed');
    } catch (auditError) {
      if (!(auditError instanceof PermissionStorageUnavailableError)) throw auditError;
    }
    throw error;
  }
}

export class PermissionDeniedError extends Error {
  constructor(
    readonly decision: 'ask' | 'deny',
    readonly auditId: string,
    readonly decidedBy?: PermissionAuditRecord['decidedBy'],
  ) {
    super('Agent operation is not authorized');
  }
}
