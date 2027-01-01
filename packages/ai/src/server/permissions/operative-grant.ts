import type { PermissionRule } from "@memoflow/ai-contracts";
import type { PermissionRepository } from "./permission.repository";
import { PermissionStorageUnavailableError } from "./permission.repository";

/** How long one aggregate plan approval may be reused after the user allowed it. */
export const OPERATIVE_GRANT_TTL_MS = 120_000;

export interface OperativePlanGrant {
  readonly owner: string;
  readonly gateway: string;
  readonly agentId: string;
  readonly planDigest: string;
  readonly expiresAt: number;
  readonly auditIds: readonly string[];
}

export function operativeGrantId(input: {
  owner: string;
  gateway: string;
  agentId: string;
  planDigest: string;
}): string {
  return `gateway:${input.gateway}:${input.agentId}:${input.planDigest}`;
}

/**
 * Bind one aggregate user approval to the composed operation it approved: the
 * trusted host supplies the caller identity, gateway and plan digest, and the
 * record expires on its own. It never widens to a different plan, tool or turn
 * because every later evaluation is recomputed against the same digest.
 */
export function createOperativePlanGrant(input: {
  owner: string;
  gateway: string;
  agentId: string;
  planDigest: string;
  auditIds: readonly string[];
  now?: number;
  ttlMs?: number;
}): OperativePlanGrant {
  const now = input.now ?? Date.now();
  return {
    owner: input.owner,
    gateway: input.gateway,
    agentId: input.agentId,
    planDigest: input.planDigest,
    expiresAt: now + (input.ttlMs ?? OPERATIVE_GRANT_TTL_MS),
    auditIds: [...input.auditIds],
  };
}

export function operativeGrantActive(
  grant: OperativePlanGrant | undefined,
  now = Date.now(),
) {
  return Boolean(grant) && (grant?.expiresAt ?? 0) > now;
}

/**
 * Persist the approved step rules so the same already-previewed plan replays
 * without asking again, while the TTL (session) and the stored rule revision
 * bounds that reuse. Storage failure simply means the next call asks again.
 */
export async function rememberOperativePlanGrant(
  repository: Pick<PermissionRepository, "saveRule">,
  grant: OperativePlanGrant,
  rules: readonly PermissionRule[],
): Promise<void> {
  if (!rules.length) return;
  try {
    for (const rule of rules)
      await repository.saveRule(grant.owner, {
        ...rule,
        id: operativeGrantId(grant) + ":" + rule.object + ":" + rule.action,
        agentId: grant.agentId,
        source: "user",
        expiresAt: grant.expiresAt,
        gateway: grant.gateway,
      });
  } catch (error) {
    if (!(error instanceof PermissionStorageUnavailableError)) throw error;
  }
}

/** Revoke the remaining rules of one plan approval, e.g. after the user withdraws it. */
export async function revokeOperativePlanGrant(
  repository: Pick<PermissionRepository, "listRules" | "removeRule">,
  grant: Pick<
    OperativePlanGrant,
    "owner" | "gateway" | "agentId" | "planDigest"
  >,
): Promise<void> {
  const prefix = operativeGrantId(grant) + ":";
  const stored = await repository.listRules(grant.owner).catch(() => []);
  for (const rule of stored)
    if (rule.gateway === grant.gateway && rule.id.startsWith(prefix))
      await repository.removeRule(grant.owner, rule.id);
}
