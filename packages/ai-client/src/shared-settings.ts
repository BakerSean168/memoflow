/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * packages/client-runtime/src/state/sharedSettings.ts (gt-i18n labels dropped;
 * pure grouping/revocation logic matches upstream).
 */
import type {
  CodexMcpToolApproval,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
} from '@memoflow/ai-contracts';

export function supportsSharedSettingsSync(environment: {
  readonly connection: { readonly phase: string };
  readonly serverConfig: object | null;
}): boolean {
  return environment.connection.phase === 'connected' && environment.serverConfig !== null;
}

export const MEMOFLOW_TOOLS_TITLE = 'MemoFlow tools';
export const alwaysAllowedCount = (count: number) => `${count} always allowed`;

type SharedSettingsApprovalSlice = {
  readonly codexMcpToolApprovals: ReadonlyArray<CodexMcpToolApproval>;
  readonly providerInstances: Readonly<
    Record<string, { readonly displayName?: string | undefined } | undefined>
  >;
};

type ProjectGroupLike = {
  readonly label: string;
  readonly members: ReadonlyArray<{
    readonly project: {
      readonly environmentId: string;
      readonly id: string;
      readonly workspaceRoot?: string | undefined;
    };
  }>;
};

export function projectToolApprovals(
  targets: readonly {
    readonly environment: { readonly environmentId: string; readonly label: string };
    readonly projectId: string | null;
    readonly settings: SharedSettingsApprovalSlice;
  }[],
  groups: readonly ProjectGroupLike[],
) {
  return targets.flatMap(({ environment, projectId, settings }) =>
    settings.codexMcpToolApprovals
      .filter((approval) => projectId === null || approval.projectId === projectId)
      .map((approval) => {
        const group = groups.find(({ members }) =>
          members.some(
            ({ project }) =>
              project.environmentId === environment.environmentId &&
              project.id === approval.projectId,
          ),
        );
        const local = group?.members.filter(
          ({ project }) => project.environmentId === environment.environmentId,
        );
        const checkout =
          local && local.length > 1
            ? local.find(({ project }) => project.id === approval.projectId)?.project.workspaceRoot
            : group?.label;
        const provider =
          settings.providerInstances[approval.instanceId]?.displayName ??
          (approval.instanceId === 'codex' ? 'Codex' : approval.instanceId);
        return {
          approval,
          environmentId: environment.environmentId,
          detail: [checkout ?? approval.projectId, provider, environment.label].join(' · '),
        };
      }),
  );
}

// Only revoke grants the user could see, even if another device saves one during the reset.
export function revokeToolApprovalWrites(
  entries: readonly {
    readonly environmentId: EnvironmentId;
    readonly approval: CodexMcpToolApproval;
  }[],
) {
  const byEnvironment = new Map<EnvironmentId, CodexMcpToolApproval[]>();
  for (const { environmentId, approval } of entries) {
    const approvals = byEnvironment.get(environmentId) ?? [];
    approvals.push(approval);
    byEnvironment.set(environmentId, approvals);
  }
  return Array.from(byEnvironment, ([environmentId, approvals]) => ({
    environmentId,
    patch: { revokeCodexMcpToolApprovals: approvals },
  }));
}

export type { ProjectId, ProviderInstanceId };
