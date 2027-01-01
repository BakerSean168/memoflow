/**
 * Shared GitHub release discovery policy for MemoFlow's self-update channels
 * (Issue #2004).
 *
 * Desktop (electron-updater / PublishedGitHubProvider) and the Android
 * Capacitor shell (MobileUpdateService) must agree on one release channel
 * policy, one installed-version channel rule and one GitHub Release asset
 * shape. This module is dependency-free and mirrors the rules the Desktop
 * updater already enforces:
 *
 * - a Nightly build only ever follows the `nightly` GitHub prerelease channel;
 *   every other installed version follows `stable` and never opts into a
 *   prerelease;
 * - release tags carry the `v` prefix and the tag version must be valid semver;
 * - drafts, unpublished releases, tag-only entries without a publish date and
 *   releases without a complete platform asset set are skipped;
 * - Android APK assets use the release pipeline's fixed naming
 *   (`MemoFlow-Android-<version>.apk` plus the `<asset>.sha256` sidecar whose
 *   first column is the asset SHA-256 digest).
 */

/** Channels a MemoFlow release can be published to (mirrors the Desktop feed). */
export const UPDATE_CHANNELS = Object.freeze(['stable', 'beta', 'canary', 'nightly'] as const);

/** Only the two channels the Android shell can follow today. */
export const MOBILE_UPDATE_CHANNELS = Object.freeze(['stable', 'nightly'] as const);

export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];
export type MobileUpdateChannelName = (typeof MOBILE_UPDATE_CHANNELS)[number];

export const DEFAULT_UPDATE_TAG_PREFIX = 'v';
export const ANDROID_UPDATE_APK_PREFIX = 'MemoFlow-Android-';
export const ANDROID_UPDATE_APK_EXTENSION = '.apk';

const NIGHTLY_VERSION_PATTERN = /^\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$/u;
const SEMVER_PATTERN =
  /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;

/** A single GitHub release asset as it appears in the REST API. */
export interface GithubReleaseAsset {
  readonly name?: unknown;
  readonly size?: unknown;
  readonly state?: unknown;
  readonly digest?: unknown;
}

/** A GitHub Release entry as consumed by the release policy. */
export interface GithubRelease {
  readonly tag_name?: unknown;
  readonly name?: unknown;
  readonly body?: unknown;
  readonly draft?: unknown;
  readonly prerelease?: unknown;
  readonly published_at?: unknown;
  readonly html_url?: unknown;
  readonly assets?: unknown;
}

/** Parsed semver components (tag version, without the `v` prefix). */
export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

/** The verified Android APK asset of a release (fixed naming + optional sidecar). */
export interface AndroidUpdateAsset {
  readonly name: string;
  readonly size: number;
  readonly digestSha256: string | null;
  readonly checksumName: string | null;
  readonly checksumSize: number | null;
}

/** A complete Android release selected for a channel. */
export interface AndroidUpdateRelease {
  readonly tagName: string;
  readonly version: string;
  readonly channel: MobileUpdateChannelName;
  readonly releaseName: string;
  readonly notes: string | null;
  readonly publishedAt: string | null;
  readonly releaseUrl: string | null;
  readonly asset: AndroidUpdateAsset;
}

/** One parsed line of a `sha256sum`-style sidecar file. */
export interface Sha256SidecarEntry {
  readonly sha256: string;
  readonly fileName: string | null;
}

/**
 * Keep an installed Nightly build on its isolated GitHub prerelease channel;
 * everything else follows Stable and never opts into a prerelease. Same rule
 * as `resolveDesktopUpdateChannelForVersion` in the Desktop updater.
 */
export function resolveUpdateChannelForVersion(version: unknown): 'stable' | 'nightly' {
  return typeof version === 'string' && NIGHTLY_VERSION_PATTERN.test(version)
    ? 'nightly'
    : 'stable';
}

/** Parse a semver string (tag version, without the `v` prefix) into numeric parts. */
export function parseSemverVersion(version: unknown): ParsedSemver | null {
  if (typeof version !== 'string') return null;
  const match = SEMVER_PATTERN.exec(version.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

/**
 * Compare two semver strings with SemVer 2.0 precedence.
 * Returns -1 when `left < right`, 0 when equal, 1 when `left > right` and
 * `null` when either side is not a valid semver version.
 */
export function compareUpdateVersions(left: unknown, right: unknown): -1 | 0 | 1 | null {
  const a = parseSemverVersion(left);
  const b = parseSemverVersion(right);
  if (!a || !b) return null;
  const numeric: readonly (keyof Pick<ParsedSemver, 'major' | 'minor' | 'patch'>)[] = [
    'major',
    'minor',
    'patch',
  ];
  for (const key of numeric) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const length = Math.max(aPre.length, bPre.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = aPre[index];
    const rightPart = bPre[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;
    const leftNumeric = /^\d+$/u.test(leftPart);
    const rightNumeric = /^\d+$/u.test(rightPart);
    if (leftNumeric && rightNumeric) {
      return Number(leftPart) < Number(rightPart) ? -1 : 1;
    }
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return leftPart < rightPart ? -1 : 1;
  }
  return 0;
}

/** True when `candidate` is a strictly newer valid version than `current`. */
export function isNewerUpdateVersion(candidate: unknown, current: unknown): boolean {
  const order = compareUpdateVersions(candidate, current);
  return order !== null && order > 0;
}

/** Strip the configured tag prefix (`v`) from a release tag; `null` when absent. */
export function releaseTagVersion(
  tagName: unknown,
  tagPrefix: string = DEFAULT_UPDATE_TAG_PREFIX,
): string | null {
  if (typeof tagName !== 'string') return null;
  if (!tagName.startsWith(tagPrefix)) return null;
  const version = tagName.slice(tagPrefix.length);
  return parseSemverVersion(version) ? version : null;
}

/** Channel implied by a release: prereleases follow their identifier, stable is `latest`. */
export function releaseChannelOf(release: GithubRelease | null | undefined): string {
  if (typeof release?.tag_name === 'string') {
    const version = releaseTagVersion(release.tag_name);
    const parsed = version ? parseSemverVersion(version) : null;
    if (parsed?.prerelease.length) return parsed.prerelease[0] as string;
  }
  return release?.prerelease === true ? 'prerelease' : 'latest';
}

/**
 * Whether a GitHub Release entry is a candidate for the requested channel.
 * Mirrors `PublishedGitHubProvider`: no drafts, publish date required, valid
 * `v`-prefixed tag, and the channel must match the prerelease identifier.
 * `latest` (Stable) never accepts a prerelease.
 */
export function isReleaseEligibleForChannel(
  release: GithubRelease | null | undefined,
  channel: string,
  tagPrefix: string = DEFAULT_UPDATE_TAG_PREFIX,
): boolean {
  if (!release || typeof release !== 'object') return false;
  if (release.draft === true) return false;
  if (
    typeof release.published_at !== 'string' ||
    !Number.isFinite(Date.parse(release.published_at))
  ) {
    return false;
  }
  const version = releaseTagVersion(release.tag_name, tagPrefix);
  if (!version) return false;
  const parsed = parseSemverVersion(version);
  const prereleaseChannel = parsed?.prerelease[0];
  if (channel === 'latest' || channel === 'stable') {
    return release.prerelease !== true && prereleaseChannel === undefined;
  }
  return release.prerelease === true && prereleaseChannel === channel;
}

/** The fixed Android release asset name for a version. */
export function androidUpdateAssetName(version: string): string {
  return `${ANDROID_UPDATE_APK_PREFIX}${version}${ANDROID_UPDATE_APK_EXTENSION}`;
}

/** Sidecar checksum asset name for an APK asset. */
export function androidUpdateChecksumAssetName(assetName: string): string {
  return `${assetName}.sha256`;
}

function uploadedAsset(
  release: GithubRelease | null | undefined,
  name: string,
): GithubReleaseAsset | null {
  if (!Array.isArray(release?.assets)) return null;
  const named = (release.assets as readonly unknown[]).filter(
    (asset): asset is GithubReleaseAsset =>
      !!asset && typeof asset === 'object' && (asset as GithubReleaseAsset).name === name,
  );
  if (named.length !== 1) return null;
  const [asset] = named;
  return asset.state === 'uploaded' &&
    typeof asset.size === 'number' &&
    Number.isInteger(asset.size) &&
    asset.size > 0
    ? asset
    : null;
}

/** GitHub exposes `sha256:<hex>` digests on release assets; accept only the SHA-256 form. */
export function normalizeReleaseAssetSha256(digest: unknown): string | null {
  if (typeof digest !== 'string') return null;
  const value = digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
  const normalized = value.trim().toLowerCase();
  return SHA256_HEX_PATTERN.test(normalized) ? normalized : null;
}

/**
 * Parse a `.sha256` sidecar (`<digest>  <file>` lines, `sha256sum` format).
 * Returns an array of `{ sha256, fileName }`; invalid lines are dropped.
 */
export function parseSha256Sidecar(text: unknown): Sha256SidecarEntry[] {
  if (typeof text !== 'string') return [];
  const entries: Sha256SidecarEntry[] = [];
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-fA-F]{64})(?:\s+\*?(.+))?$/u.exec(line);
    if (!match) continue;
    entries.push({
      sha256: match[1].toLowerCase(),
      fileName: match[2]?.trim() || null,
    });
  }
  return entries;
}

/**
 * Resolve the Android APK asset of a release. Requires the single uploaded
 * `MemoFlow-Android-<version>.apk` asset (plus optional sidecar) so an
 * incomplete release can never be offered as an update. Returns `null` when
 * the APK is missing or ambiguous.
 */
export function resolveAndroidUpdateAsset(
  release: GithubRelease | null | undefined,
  version: unknown,
): AndroidUpdateAsset | null {
  if (!release || typeof release !== 'object' || typeof version !== 'string') return null;
  const assetName = androidUpdateAssetName(version);
  const apk = uploadedAsset(release, assetName);
  if (!apk) return null;
  const checksum = uploadedAsset(release, androidUpdateChecksumAssetName(assetName));
  return {
    name: assetName,
    size: apk.size as number,
    digestSha256: normalizeReleaseAssetSha256(apk.digest),
    checksumName: checksum ? (checksum.name as string) : null,
    checksumSize: checksum ? (checksum.size as number) : null,
  };
}

/**
 * Pick the newest release of `releases` that is eligible for `channel` and
 * carries the complete Android APK asset set. Candidates are ordered by semver
 * descending, so a search budget is deterministic. Returns `null` when no
 * complete release exists in the fetched pages.
 */
export function selectLatestAndroidRelease(
  releases: readonly GithubRelease[] | null | undefined,
  channel: string,
  options: { readonly tagPrefix?: string } = {},
): AndroidUpdateRelease | null {
  const tagPrefix = options.tagPrefix ?? DEFAULT_UPDATE_TAG_PREFIX;
  if (!Array.isArray(releases)) return null;
  const candidates = releases
    .filter((release) => isReleaseEligibleForChannel(release, channel, tagPrefix))
    .map((release) => ({
      release,
      version: releaseTagVersion(release.tag_name, tagPrefix),
      parsed: parseSemverVersion(releaseTagVersion(release.tag_name, tagPrefix)),
    }))
    .filter(
      (entry): entry is { release: GithubRelease; version: string; parsed: ParsedSemver } =>
        entry.version !== null && entry.parsed !== null,
    )
    .sort((a, b) => compareUpdateVersions(b.version, a.version) ?? 0);
  for (const candidate of candidates) {
    const asset = resolveAndroidUpdateAsset(candidate.release, candidate.version);
    if (!asset) continue;
    return {
      tagName: candidate.release.tag_name as string,
      version: candidate.version,
      channel: channel === 'nightly' ? 'nightly' : 'stable',
      releaseName:
        typeof candidate.release.name === 'string' && candidate.release.name.trim()
          ? candidate.release.name
          : (candidate.release.tag_name as string),
      notes: typeof candidate.release.body === 'string' ? candidate.release.body : null,
      publishedAt:
        typeof candidate.release.published_at === 'string' ? candidate.release.published_at : null,
      releaseUrl:
        typeof candidate.release.html_url === 'string' ? candidate.release.html_url : null,
      asset,
    };
  }
  return null;
}
