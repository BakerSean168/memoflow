import { sha256Hex } from '@memoflow/shared-primitives';
import type { PortableReferenceV3 } from '@memoflow/data-portability-contracts';

async function stableUuid(seed: string): Promise<string> {
  const hex = (await sha256Hex(seed)).slice(0, 32).split('');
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
export async function deterministicGoalId(
  identityId: string,
  ref: PortableReferenceV3,
): Promise<string> {
  return `IGoalId_${await stableUuid(`portable:${identityId}:goal:${ref}`)}`;
}

export async function deterministicKeyResultId(
  identityId: string,
  ref: PortableReferenceV3,
): Promise<string> {
  return `IKeyResultId_${await stableUuid(`portable:${identityId}:key-result:${ref}`)}`;
}

export async function deterministicRecordId(
  identityId: string,
  ref: PortableReferenceV3,
): Promise<string> {
  return `IGoalRecordId_${await stableUuid(`portable:${identityId}:goal-record:${ref}`)}`;
}

export async function deterministicReviewId(
  identityId: string,
  ref: PortableReferenceV3,
): Promise<string> {
  return `IGoalReviewId_${await stableUuid(`portable:${identityId}:goal-review:${ref}`)}`;
}
