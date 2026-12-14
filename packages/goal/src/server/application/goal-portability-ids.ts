import { createHash } from 'node:crypto';
import type { PortableReferenceV3 } from '@memoflow/data-portability-contracts';

function stableUuid(seed: string): string {
  const hex = createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 32).split('');
  hex[12] = '5';
  const variant = Number.parseInt(hex[16]!, 16);
  hex[16] = ((variant & 0x3) | 0x8).toString(16);
  const raw = hex.join('');
  return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20)}`;
}

/**
 * Target identities bind the export-local portable ref, never the import
 * operation. Re-importing the same backup must resolve to the rows created by
 * the previous import instead of minting new operation-scoped ids.
 */
export function deterministicGoalId(identityId: string, ref: PortableReferenceV3): string {
  return `IGoalId_${stableUuid(`portable:${identityId}:goal:${ref}`)}`;
}

export function deterministicKeyResultId(identityId: string, ref: PortableReferenceV3): string {
  return `IKeyResultId_${stableUuid(`portable:${identityId}:key-result:${ref}`)}`;
}

export function deterministicRecordId(identityId: string, ref: PortableReferenceV3): string {
  return `IGoalRecordId_${stableUuid(`portable:${identityId}:goal-record:${ref}`)}`;
}

export function deterministicReviewId(identityId: string, ref: PortableReferenceV3): string {
  return `IGoalReviewId_${stableUuid(`portable:${identityId}:goal-review:${ref}`)}`;
}
