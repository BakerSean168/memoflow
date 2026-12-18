/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * packages/client-runtime/src/providerSkills.ts (framework-free exports; the Effect
 * Atom workspace refresh family is intentionally excluded until the engine subdomain
 * adopts adapters. Shared pure functions are 1:1).
 */
import { maskMarkdownFrontmatter } from './markdown-frontmatter';
import { getProviderClient } from './provider-presets';

export interface ProjectReadFileLike {
  readonly contents: string;
  readonly exists?: boolean | undefined;
  readonly truncated: boolean;
}

export function providerSkillInstructions(file: ProjectReadFileLike): string | null {
  if (file.exists === false || file.truncated) return null;
  return maskMarkdownFrontmatter(file.contents).trim() || null;
}

export type ProviderSkillSourceKind = 'app' | 'repo' | 'project' | 'personal' | 'system' | 'other';

function normalizePathSeparators(pathValue: string): string {
  return pathValue.replace(/\\/g, '/');
}

/** Lowercase before NFC: lowercasing can leave decomposed text, so composing comes last. */
export function providerSkillSearchText(value: string | undefined): string {
  return value?.toLowerCase().normalize('NFC') ?? '';
}

function skillNameKey({ name }: { readonly name: string }) {
  return providerSkillSearchText(name.trim());
}

export interface ProviderSkillLike {
  readonly name: string;
  readonly path?: string;
  readonly scope?: string | undefined;
  readonly enabled: boolean;
  readonly userInvocable?: boolean | undefined;
}

export function dedupeProviderSkillsByName<T extends { readonly name: string }>(
  skills: ReadonlyArray<T>,
): T[] {
  const seenNames = new Set<string>();
  return skills.filter((skill) => {
    const normalizedName = skillNameKey(skill);
    if (seenNames.has(normalizedName)) {
      return false;
    }
    seenNames.add(normalizedName);
    return true;
  });
}

/**
 * Exclude disabled and agent-only skills (Claude Code's `user-invocable: false`).
 * Skills the agent cannot start on its own can still be invoked by users in the provider's native form.
 */
export function isProviderSkillUserInvocable(
  skill: Pick<ProviderSkillLike, 'enabled' | 'userInvocable'>,
): boolean {
  return skill.enabled && skill.userInvocable !== false;
}

export function getProviderSkillsForSlashMenu<T extends ProviderSkillLike>(
  skills: ReadonlyArray<T>,
  showSkillsInSlashMenu: boolean,
): T[] {
  return showSkillsInSlashMenu
    ? dedupeProviderSkillsByName(skills.filter(isProviderSkillUserInvocable))
    : [];
}

export function getProviderSlashCommandsForSlashMenu<
  C extends { readonly name: string },
  S extends ProviderSkillLike,
>(
  slashCommands: ReadonlyArray<C>,
  skills: ReadonlyArray<S>,
  driver: string,
  showSkillsInSlashMenu = true,
  nativeCommandsShadowSkillsByDriver: (driver: string) => boolean = (driver) =>
    getProviderClient(driver)?.nativeCommandsShadowSkills === true,
): ReadonlyArray<C> {
  if (showSkillsInSlashMenu && nativeCommandsShadowSkillsByDriver(driver)) {
    return slashCommands;
  }

  const skillNames = new Set(skills.filter(isProviderSkillUserInvocable).map(skillNameKey));
  return slashCommands.filter((command) => !skillNames.has(skillNameKey(command)));
}

export function dedupeSlashMenuItems<
  T extends {
    readonly type: string;
    readonly command?: string | { readonly name: string };
    readonly skill?: { readonly name: string };
  },
>(items: T[]): T[] {
  const commands = new Set<string>();
  for (const item of items) {
    if (item.type === 'provider-slash-command' && typeof item.command === 'object') {
      commands.add(skillNameKey(item.command));
    }
  }
  return items.filter((item) => !item.skill || !commands.has(skillNameKey(item.skill)));
}

export function resolveProviderSkillSourceKind(
  skill: Pick<ProviderSkillLike, 'path' | 'scope'>,
): ProviderSkillSourceKind {
  const normalizedPath = normalizePathSeparators(skill.path ?? '');
  if (normalizedPath.includes('/.codex/plugins/') || normalizedPath.includes('/.agents/plugins/')) {
    return 'app';
  }

  const normalizedScope = skill.scope?.trim().toLowerCase();
  switch (normalizedScope) {
    case 'repo':
    case 'repository':
      return 'repo';
    case 'project':
    case 'workspace':
    case 'local':
      return 'project';
    case 'user':
    case 'personal':
      return 'personal';
    case 'system':
      return 'system';
    case undefined:
    case '':
      return 'other';
    default:
      return 'other';
  }
}

export interface ProviderWorkspaceSnapshotLike {
  readonly cwd: string;
  readonly fallbackCwd?: string | undefined;
  readonly checkedAt: string;
  readonly slashCommands: ReadonlyArray<{ readonly name: string; readonly description?: string }>;
  readonly slashCommandsPending?: boolean | undefined;
  readonly skills: ReadonlyArray<ProviderSkillLike>;
  readonly optionDescriptors?: ReadonlyArray<unknown> | undefined;
  readonly models?: ReadonlyArray<unknown> | undefined;
  readonly modelsPending?: boolean | undefined;
}

export interface ServerProviderLike {
  readonly instanceId: string;
  readonly driver: string;
  readonly models: ReadonlyArray<{ readonly slug: string; readonly name?: string }>;
  readonly slashCommands: ReadonlyArray<{ readonly name: string; readonly description?: string }>;
  readonly skills: ReadonlyArray<ProviderSkillLike>;
  readonly workspaceSnapshots?: ReadonlyArray<ProviderWorkspaceSnapshotLike> | undefined;
}

export const PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS = 5 * 60_000;

function resolveProviderWorkspaceSnapshot(
  provider: ServerProviderLike,
  cwd: string | null | undefined,
): ProviderWorkspaceSnapshotLike | undefined {
  if (!cwd) return undefined;
  return provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
}

export function isProviderWorkspaceSnapshotCurrent(
  snapshot: Pick<ProviderWorkspaceSnapshotLike, 'checkedAt'>,
  nowMs: number,
): boolean {
  return nowMs - Date.parse(snapshot.checkedAt) < PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS;
}

export function isProviderWorkspaceSnapshotPending(
  snapshot: Pick<ProviderWorkspaceSnapshotLike, 'slashCommandsPending' | 'modelsPending'>,
): boolean {
  return snapshot.slashCommandsPending === true || snapshot.modelsPending === true;
}

function hasCompleteProviderWorkspaceSnapshot(
  provider: ServerProviderLike | null | undefined,
  cwd: string | null | undefined,
): boolean {
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  return Boolean(snapshot && !isProviderWorkspaceSnapshotPending(snapshot));
}

function hasCurrentProviderWorkspaceSnapshot(
  provider: ServerProviderLike | null | undefined,
  cwd: string | null | undefined,
  nowMs: number,
): boolean {
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  return Boolean(
    snapshot &&
    !isProviderWorkspaceSnapshotPending(snapshot) &&
    isProviderWorkspaceSnapshotCurrent(snapshot, nowMs),
  );
}

// The agent reloads skills on these, but the composer's per-cwd skill list is cached separately.
const SKILL_RELOAD_COMMANDS = new Set(['/reload-skills', '/reload-plugins']);

export function isSkillReloadCommand(prompt: string): boolean {
  return SKILL_RELOAD_COMMANDS.has(prompt.trim().toLowerCase());
}

export function resolveProviderSkillsForCwd(
  provider: ServerProviderLike,
  cwd: string | null | undefined,
): ServerProviderLike['skills'] {
  return resolveProviderWorkspaceSnapshot(provider, cwd)?.skills ?? provider.skills;
}

/** A skill a sent message can name. Only the name is known until the thread's folder is scanned. */
export type ProviderMentionSkill = Pick<ProviderSkillLike, 'name'> &
  Partial<
    Pick<
      ProviderSkillLike & {
        displayName?: string;
        description?: string;
        shortDescription?: string;
      },
      'displayName' | 'description' | 'shortDescription' | 'path'
    >
  >;

/**
 * The skills sent messages show as chips. A provider that lists skills per folder has none before
 * the folder's scan answers, so the names kept from its last scan stand in until then. Never offer
 * these as commands: the folder's own skills and overrides are not known yet.
 */
export function resolveProviderMentionSkillsForCwd(
  provider: ServerProviderLike,
  cwd: string | null | undefined,
  retained: ReadonlyArray<{
    readonly instanceId: string;
    readonly skills: ReadonlyArray<ProviderMentionSkill>;
  }>,
): ReadonlyArray<ProviderMentionSkill> {
  const snapshot = resolveProviderWorkspaceSnapshot(provider, cwd);
  if (snapshot !== undefined) return snapshot.skills;
  if (provider.skills.length > 0) return provider.skills;
  return (
    retained.find((entry) => entry.instanceId === provider.instanceId)?.skills ?? provider.skills
  );
}

export function resolveProviderSlashCommandsForCwd(
  provider: ServerProviderLike,
  cwd: string | null | undefined,
): ServerProviderLike['slashCommands'] {
  return resolveProviderWorkspaceSnapshot(provider, cwd)?.slashCommands ?? provider.slashCommands;
}

/** A project's own provider config can add models that only its workspace snapshot lists. */
function resolveProviderModelsForCwd(
  provider: ServerProviderLike,
  cwd: string | null | undefined,
): ServerProviderLike['models'] {
  return (
    (resolveProviderWorkspaceSnapshot(provider, cwd)?.models as
      | ServerProviderLike['models']
      | undefined) ?? provider.models
  );
}

/** Providers keep their identity unless the cwd has its own catalog. */
export function resolveProvidersForCwd<P extends ServerProviderLike>(
  providers: ReadonlyArray<P>,
  cwd: string | null | undefined,
): ReadonlyArray<P> {
  const resolved = providers.map((provider) => {
    const models = resolveProviderModelsForCwd(provider, cwd);
    return models === provider.models ? provider : { ...provider, models };
  });
  return resolved.every((provider, index) => provider === providers[index]) ? providers : resolved;
}

const WORKSPACE_SNAPSHOT_RETRY_COOLDOWN_MS = 10_000;
// A cwd that never scans, such as a deleted worktree, would otherwise retry forever.
const WORKSPACE_SNAPSHOT_MAX_ATTEMPTS = 3;

export interface ProviderWorkspaceSnapshotRefreshState {
  readonly requestedAt: number | null;
  readonly retryNotBefore: number | null;
  readonly failedAttempts: number;
  readonly hadSnapshot: boolean;
  readonly snapshotPending: boolean;
}

const initialProviderWorkspaceSnapshotRefreshState: ProviderWorkspaceSnapshotRefreshState = {
  requestedAt: null,
  retryNotBefore: null,
  failedAttempts: 0,
  hadSnapshot: false,
  snapshotPending: false,
};

/**
 * Decides whether a composer looking at `cwd` should ask the server to rescan
 * the provider's workspace, and when to look again if a retry is due while the
 * server still reports the scan as pending.
 */
export function planProviderWorkspaceSnapshotRefresh(
  previous: ProviderWorkspaceSnapshotRefreshState,
  provider: ServerProviderLike | null | undefined,
  cwd: string,
  now: number,
): {
  readonly state: ProviderWorkspaceSnapshotRefreshState;
  readonly refresh: boolean;
  readonly recheckAt: number | null;
} {
  const hasSnapshot = hasCompleteProviderWorkspaceSnapshot(provider, cwd);
  const snapshot = provider && resolveProviderWorkspaceSnapshot(provider, cwd);
  const pending = Boolean(snapshot && isProviderWorkspaceSnapshotPending(snapshot));
  // Losing a snapshot (the server dropped it) lifts both the TTL and the retry
  // cooldown so the scan happens at once.
  const lost = previous.hadSnapshot && !hasSnapshot;
  const requestedAt = lost ? null : previous.requestedAt;
  const retryNotBefore =
    lost || (previous.retryNotBefore !== null && now >= previous.retryNotBefore)
      ? null
      : previous.retryNotBefore;
  const state = {
    requestedAt,
    retryNotBefore,
    failedAttempts:
      lost || (requestedAt !== null && now - requestedAt >= PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS)
        ? 0
        : previous.failedAttempts,
    hadSnapshot: hasSnapshot,
    snapshotPending: pending,
  };
  // A fallback snapshot lists another directory's skills because this cwd's folder was missing.
  // Nothing announces the folder's return, so the next checks ask again; the server answers
  // from its cached scan while the folder is still gone.
  const fallback =
    snapshot?.fallbackCwd !== undefined && state.failedAttempts < WORKSPACE_SNAPSHOT_MAX_ATTEMPTS;
  const refresh =
    (requestedAt === null ||
      now - requestedAt >=
        (fallback ? WORKSPACE_SNAPSHOT_RETRY_COOLDOWN_MS : PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS)) &&
    (fallback || !hasCurrentProviderWorkspaceSnapshot(provider, cwd, now)) &&
    retryNotBefore === null;
  if (refresh) {
    return { state: { ...state, requestedAt: now }, refresh: true, recheckAt: null };
  }
  return { state, refresh: false, recheckAt: pending ? retryNotBefore : null };
}

/**
 * A scan that failed, or finished without a complete snapshot, cools down
 * before retrying. After the last attempt the request marker stays, so only
 * the TTL (or a snapshot loss) lets the next scan through.
 */
export function failProviderWorkspaceSnapshotRefresh(
  state: ProviderWorkspaceSnapshotRefreshState,
  requestedAt: number,
  now: number,
  cooldownMs = WORKSPACE_SNAPSHOT_RETRY_COOLDOWN_MS,
): ProviderWorkspaceSnapshotRefreshState {
  // A newer request, or a snapshot loss, already superseded this one.
  if (state.requestedAt !== requestedAt) return state;
  const failedAttempts = state.failedAttempts + 1;
  if (failedAttempts >= WORKSPACE_SNAPSHOT_MAX_ATTEMPTS) return { ...state, failedAttempts };
  return {
    ...state,
    requestedAt: null,
    retryNotBefore: cooldownMs === 0 ? null : now + cooldownMs,
    failedAttempts,
  };
}

/**
 * A scan is in flight, or the server is still discovering, for a cwd without a
 * complete snapshot, so its skills and commands may still arrive. A failed scan
 * clears `requestedAt`, and exhausted attempts end it, so this cannot stay true
 * for a scan that will not finish.
 */
export function isProviderWorkspaceSnapshotScanning(
  state: ProviderWorkspaceSnapshotRefreshState | undefined,
): boolean {
  return (
    state !== undefined &&
    (state.requestedAt !== null || state.snapshotPending) &&
    !state.hadSnapshot &&
    state.failedAttempts < WORKSPACE_SNAPSHOT_MAX_ATTEMPTS
  );
}
