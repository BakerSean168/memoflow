import type { Prisma } from '@memoflow/database';

/** Conditional uploads must hold this lock until their transaction commits. */
export async function lockProfileImportAccountRevision(
  tx: Prisma.TransactionClient,
  identityId: string,
): Promise<string | null> {
  const [account] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM accounts WHERE id = ${identityId} AND status = 'Active' FOR NO KEY UPDATE
  `;
  if (!account) return null;
  const [available] = await tx.$queryRaw<{ installed: boolean }[]>`
    SELECT to_regprocedure('public.profile_import_revision_coverage_current()') IS NOT NULL AS installed
  `;
  if (!available?.installed) return null;
  const [row] = await tx.$queryRaw<{ revision: string }[]>`
    SELECT revision::text
    FROM profile_import_account_revisions
    WHERE id = ${identityId} AND coverage_version = 1
      AND public.profile_import_revision_coverage_current()
    FOR UPDATE
  `;
  return row?.revision ?? null;
}
