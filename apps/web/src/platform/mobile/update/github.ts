/**
 * GitHub release discovery for the MemoFlow Android self-update (#2004).
 *
 * The release channel / version / asset rules are NOT re-implemented here: this
 * module only fetches raw GitHub Release pages and delegates channel matching,
 * semver ordering and APK asset resolution to the shared
 * `@memoflow/desktop-contracts/update-release-policy` module that the Desktop
 * updater also uses. One policy, two surfaces.
 */
import {
  selectLatestAndroidRelease,
  type GithubRelease,
} from '@memoflow/desktop-contracts/update-release-policy';
import type { MobileUpdateChannel, MobileUpdateReleaseView } from '@memoflow/app-vue/web-core';

/** GitHub repository the release feed is read from (mirrors desktop-update-release.json). */
export const MOBILE_UPDATE_RELEASE_OWNER = 'BakerSean168';
export const MOBILE_UPDATE_RELEASE_REPO = 'memoflow';

const GITHUB_RELEASE_API = `https://api.github.com/repos/${MOBILE_UPDATE_RELEASE_OWNER}/${MOBILE_UPDATE_RELEASE_REPO}/releases`;

/** Map the shell's installed-version channel onto the release-policy channel name. */
function policyChannelFor(channel: MobileUpdateChannel): 'latest' | 'nightly' {
  return channel === 'nightly' ? 'nightly' : 'latest';
}

export interface GithubFetchFailure {
  readonly code: 'network-unavailable' | 'feed-unavailable';
  readonly message: string;
}

function isGithubFetchFailure(value: unknown): value is GithubFetchFailure {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { code?: unknown }).code === 'string'
  );
}

interface MobileUpdateFetchDeps {
  /** Injected for tests; defaults to the global `fetch`. */
  readonly fetchImpl?: typeof fetch;
}

/** Download the APK / checksum asset URLs from a selected release. */
function absoluteAssetUrl(release: GithubRelease, name: string | null): string | null {
  if (!name || !Array.isArray(release.assets)) return null;
  const asset = (release.assets as readonly GithubReleaseAssetLike[]).find(
    (candidate) => candidate?.name === name,
  );
  return typeof asset?.browser_download_url === 'string' ? asset.browser_download_url : null;
}

interface GithubReleaseAssetLike {
  readonly name?: unknown;
  readonly browser_download_url?: unknown;
}

/**
 * Fetch the newest complete release for `channel` and normalize it for the
 * mobile shell. Returns `null` when the channel has no complete Android release
 * (the shell then reports "up to date"). Throws a classified failure
 * (`network-unavailable` / `feed-unavailable`) otherwise.
 */
export async function fetchLatestMobileRelease(
  channel: MobileUpdateChannel,
  deps: MobileUpdateFetchDeps = {},
): Promise<MobileUpdateReleaseView | null> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(`${GITHUB_RELEASE_API}?per_page=30`, {
      headers: { Accept: 'application/vnd.github+json' },
    });
  } catch (error) {
    const failure: GithubFetchFailure = {
      code: 'network-unavailable',
      message: error instanceof Error ? error.message : 'network request failed',
    };
    throw failure;
  }
  if (!response.ok) {
    const failure: GithubFetchFailure = {
      code: 'feed-unavailable',
      message: `release feed responded ${response.status}`,
    };
    throw failure;
  }
  let releases: GithubRelease[];
  try {
    const parsed: unknown = await response.json();
    if (!Array.isArray(parsed)) throw new TypeError('release feed is not a list');
    releases = parsed as GithubRelease[];
  } catch (error) {
    const failure: GithubFetchFailure = {
      code: 'feed-unavailable',
      message: error instanceof Error ? error.message : 'invalid release feed',
    };
    throw failure;
  }

  const selected = selectLatestAndroidRelease(releases, policyChannelFor(channel));
  if (!selected) return null;

  const rawRelease = releases.find((entry) => entry.tag_name === selected.tagName);
  const assetUrl = rawRelease ? absoluteAssetUrl(rawRelease, selected.asset.name) : null;
  const checksumUrl = rawRelease ? absoluteAssetUrl(rawRelease, selected.asset.checksumName) : null;
  // A release without a downloadable APK URL cannot be offered: treat it as no
  // update rather than surfacing a broken "available" / download failure.
  if (!assetUrl) return null;

  return {
    version: selected.version,
    tagName: selected.tagName,
    channel: selected.channel,
    publishedAt: selected.publishedAt,
    releaseNotes: selected.notes,
    releaseUrl: selected.releaseUrl,
    asset: selected.asset,
    assetUrl,
    checksumUrl,
    checksumSha256: selected.asset.digestSha256,
  };
}

export { isGithubFetchFailure };
