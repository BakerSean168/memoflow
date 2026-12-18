/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * apps/web/src/components/settings/ProviderSettingsPanel.logic.ts.
 *
 * The remote-environment grant helpers keep upstream behavior against MemoFlow's
 * plain string ids; no T3 auth/cloud runtime is imported.
 */
import {
  AuthProvidersManageScope,
  sessionGrantsScope,
  type SessionGrantInput,
} from '@memoflow/ai-contracts';

export interface ProviderEnvironmentOptionLike {
  readonly environmentId: string;
  readonly label: string;
  readonly pinned?: boolean;
}

type ProjectProviderOverride = { readonly enabled?: boolean | undefined };
export type ProjectSettingsOverrides = Record<string, unknown> & {
  readonly providerInstances?: Readonly<Record<string, ProjectProviderOverride>> | undefined;
};
type ProviderInstanceConfigLike = {
  readonly driver?: string | undefined;
  readonly enabled?: boolean | undefined;
  readonly config?: unknown;
  readonly [key: string]: unknown;
};
type ServerSettingsLike = {
  readonly projectSettingsOverrides: Readonly<Record<string, ProjectSettingsOverrides>>;
};

export function isProviderSettingsEnvironmentAvailable(input: {
  readonly connectionPhase: string;
  readonly hasServerConfig: boolean;
}): boolean {
  return input.connectionPhase === 'connected' && input.hasServerConfig;
}

export function compareProviderEnvironmentBaseOrder(
  left: ProviderEnvironmentOptionLike,
  right: ProviderEnvironmentOptionLike,
  primaryEnvironmentId: string | null,
): number {
  const leftIsPrimary = left.environmentId === primaryEnvironmentId;
  const rightIsPrimary = right.environmentId === primaryEnvironmentId;
  if (leftIsPrimary !== rightIsPrimary) return leftIsPrimary ? -1 : 1;
  return (
    left.label.localeCompare(right.label) ||
    String(left.environmentId).localeCompare(String(right.environmentId))
  );
}

export function buildProviderEnvironmentOptions<T extends ProviderEnvironmentOptionLike>(
  environments: ReadonlyArray<T>,
  primaryEnvironmentId: string | null,
  environmentIds?: readonly string[],
): ReadonlyArray<T> {
  const allowed = environmentIds ? new Set(environmentIds) : null;
  return [...environments]
    .filter((environment) => !allowed || allowed.has(environment.environmentId))
    .sort((left, right) => {
      const leftPinned = left.pinned === true;
      const rightPinned = right.pinned === true;
      if (leftPinned !== rightPinned) return leftPinned ? -1 : 1;
      return compareProviderEnvironmentBaseOrder(left, right, primaryEnvironmentId);
    });
}

export function resolveSelectedProviderEnvironmentId(
  environments: ReadonlyArray<ProviderEnvironmentOptionLike>,
  selectedEnvironmentId: string | null,
  primaryEnvironmentId: string | null,
): string | null {
  if (
    selectedEnvironmentId !== null &&
    environments.some((environment) => environment.environmentId === selectedEnvironmentId)
  ) {
    return selectedEnvironmentId;
  }
  if (
    primaryEnvironmentId !== null &&
    environments.some((environment) => environment.environmentId === primaryEnvironmentId)
  ) {
    return primaryEnvironmentId;
  }
  return (
    [...environments].sort((left, right) =>
      compareProviderEnvironmentBaseOrder(left, right, primaryEnvironmentId),
    )[0]?.environmentId ?? null
  );
}

export type ProviderEnvironmentAccess =
  | { readonly kind: 'editable' }
  | { readonly kind: 'loading'; readonly reason: 'config' | 'permissions' }
  | { readonly kind: 'read-only' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'error' };

export type ProviderOperateAccess = 'granted' | 'denied' | 'pending';

export function resolveRemoteOperateAccess(input: {
  readonly session: SessionGrantInput | null;
  readonly isPending: boolean;
  readonly hasError: boolean;
}): ProviderOperateAccess {
  if (input.hasError) return 'denied';
  if (input.session === null) return input.isPending ? 'pending' : 'denied';
  return sessionGrantsScope(input.session, AuthProvidersManageScope) ? 'granted' : 'denied';
}

/** Send providerInstances even when empty; omission preserves the stored map for older clients. */
/** Older servers save an instance without the fields their schema lacks (e.g. `usageAccess`). */
export function providerInstanceFieldsDropped(
  sent: ProviderInstanceConfigLike,
  saved: ProviderInstanceConfigLike | undefined,
): boolean {
  if (saved === undefined) return false;
  return Object.entries(sent).some(
    ([key, value]) => key !== 'config' && value !== undefined && saved[key] === undefined,
  );
}

export function buildProviderInstanceOverridePatch(
  settings: Pick<ServerSettingsLike, 'projectSettingsOverrides'>,
  projectIds: readonly string[],
  instanceId: string,
  value: boolean | undefined,
): Record<string, ProjectSettingsOverrides | null> {
  const patch: Record<string, ProjectSettingsOverrides | null> = {};
  for (const projectId of projectIds) {
    const current = settings.projectSettingsOverrides[projectId];
    const instances: Record<string, ProjectProviderOverride> = { ...current?.providerInstances };
    const instance: { enabled?: boolean } = { ...instances[instanceId] };
    if (value === undefined) delete instance.enabled;
    else instance.enabled = value;
    if (Object.keys(instance).length > 0) instances[instanceId] = instance;
    else delete instances[instanceId];

    const { providerInstances: _omit, ...rest } = (current ?? {}) as Record<string, unknown>;
    const nextEntry: ProjectSettingsOverrides = { ...rest, providerInstances: instances };
    patch[projectId] =
      Object.keys(rest).length === 0 && Object.keys(instances).length === 0 ? null : nextEntry;
  }
  return patch;
}

export function classifyProviderEnvironmentAccess(input: {
  readonly connectionPhase: string;
  readonly hasServerConfig: boolean;
  readonly operateAccess: ProviderOperateAccess;
}): ProviderEnvironmentAccess {
  if (input.connectionPhase === 'error') return { kind: 'error' };
  if (input.connectionPhase !== 'connected') return { kind: 'unavailable' };
  if (!input.hasServerConfig) return { kind: 'loading', reason: 'config' };
  if (input.operateAccess === 'pending') return { kind: 'loading', reason: 'permissions' };
  if (input.operateAccess === 'denied') return { kind: 'read-only' };
  return { kind: 'editable' };
}
