/**
 * Goal draft storage scope key & stale-write guard (#1689 F3).
 *
 * Reuses the same server / profile / identity / guest isolation rules as
 * `mobileDatabaseFilename` (`./offline/db-filename`) so Goal draft checkpoints
 * are partitioned identically to the opened local SQLite database without
 * coupling this module to DI, runtime bootstrap, or IndexedDB schema changes.
 *
 * Scope key format:
 * - Web browser: `web:<identityId>` (preserves existing `di-app.ts` behavior)
 * - Mobile guest: `mobile:guest:<encodedGuestServerScope>:<encodedProfileSlug>:<encodedIdentityId>`
 * - Mobile cloud: `mobile:cloud:<encodedServerOrigin>:<encodedProfileSlug>:<encodedIdentityId>`
 */
import {
  GUEST_DATABASE_SERVER_SCOPE,
  normalizeServerOrigin,
  profileSlug,
} from './offline/db-filename';

export const GOAL_DRAFT_SCOPE_WEB_PREFIX = 'web';
export const GOAL_DRAFT_SCOPE_MOBILE_PREFIX = 'mobile';

export interface WebGoalDraftScopeInput {
  readonly mode: 'web';
  readonly identityId: string | null | undefined;
}

export interface MobileGoalDraftScopeInput {
  readonly mode: 'mobile';
  readonly serverBaseUrl: string | null | undefined;
  readonly profile?: string;
  readonly identityId: string | null | undefined;
  readonly guest?: boolean;
}

export type GoalDraftScopeInput = WebGoalDraftScopeInput | MobileGoalDraftScopeInput;

/**
 * Resolve the synchronous Goal draft scope key for the active session.
 * Returns `null` when no non-empty identity is active.
 */
export function resolveGoalDraftScope(input: GoalDraftScopeInput): string | null {
  const identity = input.identityId?.trim();
  if (!identity) return null;

  if (input.mode === 'web') {
    return `${GOAL_DRAFT_SCOPE_WEB_PREFIX}:${identity}`;
  }

  const kind = input.guest ? 'guest' : 'cloud';
  const serverScope = input.guest
    ? GUEST_DATABASE_SERVER_SCOPE
    : normalizeServerOrigin(input.serverBaseUrl);
  const profile = profileSlug(input.profile ?? 'default');

  return [
    GOAL_DRAFT_SCOPE_MOBILE_PREFIX,
    kind,
    encodeURIComponent(serverScope),
    encodeURIComponent(profile),
    encodeURIComponent(identity),
  ].join(':');
}

export class GoalDraftScopeChangedError extends Error {
  constructor(
    readonly expectedScope: string,
    readonly currentScope: string | null,
  ) {
    super('Draft identity changed');
    this.name = 'GoalDraftScopeChangedError';
  }
}

/**
 * Verify that `currentScope` still matches `expectedScope`.
 * Throws `GoalDraftScopeChangedError` if the expected scope is empty or the
 * active scope has changed (for example after logout or account switch).
 */
export function assertGoalDraftScope(
  expectedScope: string,
  currentScope: string | null | undefined,
): string {
  const normalizedCurrent = currentScope ?? null;
  if (!expectedScope || normalizedCurrent !== expectedScope) {
    throw new GoalDraftScopeChangedError(expectedScope, normalizedCurrent);
  }
  return expectedScope;
}

export interface GoalDraftScopeGuard {
  /** Capture the current active scope key (`null` when signed out). */
  capture(): string | null;
  /** Return whether `expectedScope` is non-empty and still active. */
  isCurrent(expectedScope: string): boolean;
  /** Throw `GoalDraftScopeChangedError` unless `expectedScope` is still active. */
  assert(expectedScope: string): string;
  /**
   * Run an async operation guarded by `expectedScope` both before invocation
   * and after resolution, rejecting late completions after an identity change.
   */
  run<T>(expectedScope: string, operation: () => Promise<T>): Promise<T>;
}

/**
 * Create a pure stale-write guard bound to a scope reader callback.
 * Callers can pass this into draft storage adapters later during DI wiring.
 */
export function createGoalDraftScopeGuard(
  getCurrentScope: () => string | null,
): GoalDraftScopeGuard {
  const assertCurrent = (expectedScope: string): string =>
    assertGoalDraftScope(expectedScope, getCurrentScope());

  return {
    capture: () => getCurrentScope(),
    isCurrent: (expectedScope: string) =>
      Boolean(expectedScope) && getCurrentScope() === expectedScope,
    assert: assertCurrent,
    async run<T>(expectedScope: string, operation: () => Promise<T>): Promise<T> {
      assertCurrent(expectedScope);
      const result = await operation();
      assertCurrent(expectedScope);
      return result;
    },
  };
}
