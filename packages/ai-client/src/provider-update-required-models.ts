/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * packages/client-runtime/src/providerUpdateRequiredModels.ts (gt-i18n calls
 * resolved through an optional plain resolver; English text matches upstream).
 */
import { PROVIDER_DISPLAY_NAMES, type ProviderDriverKind } from '@memoflow/ai-contracts';
import { formatConjunctionList } from './list-format';
import { compareSemverVersions, parseSemver } from './semver';

const CLAUDE_CODE_NAME = 'Claude Code';

function withV(version: string): string {
  return version.startsWith('v') ? version : `v${version}`;
}

// The stable cask lags npm; the conflicting claude-code@latest cask tracks it.
const HOMEBREW_STABLE_CASK_UPDATE_COMMAND = 'brew upgrade --cask claude-code';
const HOMEBREW_LATEST_CASK_SWITCH_COMMAND =
  'brew uninstall --cask claude-code && brew install --cask claude-code@latest';

export interface UpdateRequiredProviderLike {
  readonly driver: ProviderDriverKind | string;
  readonly updateRequiredModels?:
    | ReadonlyArray<{
        readonly slug: string;
        readonly name: string;
        readonly minVersion: string;
      }>
    | undefined;
  readonly versionAdvisory?:
    | {
        readonly latestVersion?: string | undefined;
        readonly updateCommand?: string | undefined;
      }
    | undefined;
}

function matchingUpdateRequiredModels(provider: UpdateRequiredProviderLike, searchQuery: string) {
  const query = searchQuery.trim().toLocaleLowerCase();
  return (provider.updateRequiredModels ?? []).filter(
    (model) =>
      query.length === 0 ||
      model.name.toLocaleLowerCase().includes(query) ||
      model.slug.toLocaleLowerCase().includes(query),
  );
}

function highestMinVersion(models: ReadonlyArray<{ readonly minVersion: string }>): string {
  return models
    .map((model) => model.minVersion)
    .reduce((highest, version) =>
      compareSemverVersions(version, highest) > 0 ? version : highest,
    );
}

function channelLatestVersionBelow(
  provider: UpdateRequiredProviderLike,
  minVersion: string,
): string | null {
  const latestVersion = provider.versionAdvisory?.latestVersion;
  return latestVersion &&
    parseSemver(latestVersion) &&
    parseSemver(minVersion) &&
    compareSemverVersions(latestVersion, minVersion) < 0
    ? latestVersion
    : null;
}

/** True when the provider's own update cannot reach the version its update-required models need. */
export function providerUpdateChannelLags(
  provider: UpdateRequiredProviderLike,
  searchQuery = '',
): boolean {
  const models = matchingUpdateRequiredModels(provider, searchQuery);
  return (
    models.length > 0 && channelLatestVersionBelow(provider, highestMinVersion(models)) !== null
  );
}

export function formatProviderUpdateRequiredNotice(
  provider: UpdateRequiredProviderLike,
  searchQuery = '',
  resolve: (text: string) => string = (text) => text,
  locale = 'en',
): string | null {
  const models = matchingUpdateRequiredModels(provider, searchQuery);
  if (models.length === 0) return null;
  const minVersion = highestMinVersion(models);
  const providerName =
    provider.driver === 'claudeAgent'
      ? CLAUDE_CODE_NAME
      : (PROVIDER_DISPLAY_NAMES[provider.driver as ProviderDriverKind] ?? provider.driver);
  const version = withV(minVersion);
  const names = formatConjunctionList(
    models.map((model) => model.name),
    locale,
    resolve,
  );
  const runtime = provider.driver === 'codex' ? 'codex' : 'other';
  const latestVersion = channelLatestVersionBelow(provider, minVersion);
  if (
    latestVersion &&
    provider.driver === 'claudeAgent' &&
    provider.versionAdvisory?.updateCommand === HOMEBREW_STABLE_CASK_UPDATE_COMMAND
  ) {
    return resolve(
      `Using ${names} requires ${providerName} ${version} or newer, but the claude-code Homebrew cask only has ${withV(latestVersion)}. Switch to the claude-code@latest cask: ${HOMEBREW_LATEST_CASK_SWITCH_COMMAND}`,
    );
  }
  if (latestVersion) {
    return resolve(
      runtime === 'codex'
        ? `Using ${names} requires the Codex CLI ${version} or newer, but the newest this install can update to is ${withV(latestVersion)}. Install the Codex CLI another way or wait for a newer release.`
        : `Using ${names} requires ${providerName} ${version} or newer, but the newest this install can update to is ${withV(latestVersion)}. Install ${providerName} another way or wait for a newer release.`,
    );
  }
  return resolve(
    runtime === 'codex'
      ? `Update the Codex CLI to ${version} or newer to use ${names}.`
      : `Update ${providerName} to ${version} or newer to use ${names}.`,
  );
}
