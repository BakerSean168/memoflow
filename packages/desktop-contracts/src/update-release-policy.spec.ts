import { describe, expect, it } from 'vitest';
import {
  androidUpdateAssetName,
  compareUpdateVersions,
  isNewerUpdateVersion,
  isReleaseEligibleForChannel,
  normalizeReleaseAssetSha256,
  parseSha256Sidecar,
  releaseChannelOf,
  releaseTagVersion,
  resolveAndroidUpdateAsset,
  resolveUpdateChannelForVersion,
  selectLatestAndroidRelease,
} from './update-release-policy';

describe('installed version update channel (shared with Desktop)', () => {
  it('keeps an installed Nightly on the isolated nightly channel', () => {
    expect(resolveUpdateChannelForVersion('0.28.1-nightly.20270101.352')).toBe('nightly');
  });

  it.each([
    '0.28.1',
    '0.28.1-beta.1',
    '0.28.1-nightly',
    'garbage-nightly.20270101.1',
    '0.28.1-nightly.20270101.1-extra',
    '',
  ])('does not opt %s into Nightly', (version) => {
    expect(resolveUpdateChannelForVersion(version)).toBe('stable');
  });
});

describe('semver comparison', () => {
  it('orders numeric parts before prerelease identifiers', () => {
    expect(compareUpdateVersions('0.28.1', '0.28.0')).toBe(1);
    expect(compareUpdateVersions('0.28.1', '0.28.1')).toBe(0);
    expect(compareUpdateVersions('0.9.0', '0.10.0')).toBe(-1);
    expect(compareUpdateVersions('0.28.1', '0.28.1-nightly.20270101.352')).toBe(1);
    expect(
      compareUpdateVersions('0.28.1-nightly.20270101.352', '0.28.1-nightly.20261231.348'),
    ).toBe(1);
    expect(
      compareUpdateVersions('0.28.1-nightly.20261231.349', '0.28.1-nightly.20261231.348'),
    ).toBe(1);
    expect(
      compareUpdateVersions('0.28.1-nightly.20261231.348', '0.28.1-nightly.20261231.348'),
    ).toBe(0);
    expect(compareUpdateVersions('0.28.1-alpha', '0.28.1-alpha.1')).toBe(-1);
  });

  it('rejects invalid versions instead of guessing', () => {
    expect(compareUpdateVersions('garbage', '0.28.1')).toBeNull();
    expect(isNewerUpdateVersion('0.28.2', '0.28.1')).toBe(true);
    expect(isNewerUpdateVersion('0.28.1', '0.28.1')).toBe(false);
    expect(isNewerUpdateVersion('0.28.0', '0.28.1')).toBe(false);
    expect(isNewerUpdateVersion('garbage', '0.28.1')).toBe(false);
  });
});

describe('release channel eligibility', () => {
  const base = {
    tag_name: 'v0.28.2',
    draft: false,
    prerelease: false,
    published_at: '2027-01-02T00:00:00Z',
    assets: [],
  };

  it('strips the tag prefix and rejects tags without semver', () => {
    expect(releaseTagVersion('v0.28.2')).toBe('0.28.2');
    expect(releaseTagVersion('0.28.2')).toBeNull();
    expect(releaseTagVersion('vnightly')).toBeNull();
  });

  it('matches stable releases only on latest and never accepts prereleases', () => {
    expect(isReleaseEligibleForChannel(base, 'latest')).toBe(true);
    expect(isReleaseEligibleForChannel({ ...base, prerelease: true }, 'latest')).toBe(false);
    expect(isReleaseEligibleForChannel({ ...base, published_at: null }, 'latest')).toBe(false);
    expect(isReleaseEligibleForChannel({ ...base, draft: true }, 'latest')).toBe(false);
    expect(releaseChannelOf(base)).toBe('latest');
  });

  it('matches nightly prereleases only on the nightly channel', () => {
    const nightly = {
      ...base,
      tag_name: 'v0.28.1-nightly.20270101.352',
      prerelease: true,
    };
    expect(isReleaseEligibleForChannel(nightly, 'nightly')).toBe(true);
    expect(isReleaseEligibleForChannel(nightly, 'latest')).toBe(false);
    expect(releaseChannelOf(nightly)).toBe('nightly');
  });
});

describe('Android APK asset resolution', () => {
  const asset = (name: string, size: number, digest?: string) => ({
    name,
    size,
    state: 'uploaded',
    ...(digest ? { digest } : {}),
  });

  it('uses the fixed release asset naming', () => {
    expect(androidUpdateAssetName('0.29.0')).toBe('MemoFlow-Android-0.29.0.apk');
  });

  it('selects the single uploaded APK and its sidecar', () => {
    const apkName = 'MemoFlow-Android-0.29.0.apk';
    const resolved = resolveAndroidUpdateAsset(
      {
        assets: [
          asset(apkName, 33_917_374, 'sha256:ABCDEF'),
          asset(`${apkName}.sha256`, 115),
          asset('SHA256SUMS.txt', 800),
        ],
      },
      '0.29.0',
    );
    expect(resolved).toEqual({
      name: apkName,
      size: 33_917_374,
      digestSha256: null,
      checksumName: `${apkName}.sha256`,
      checksumSize: 115,
    });
  });

  it('refuses ambiguous or incomplete APK assets', () => {
    const apkName = 'MemoFlow-Android-0.29.0.apk';
    expect(resolveAndroidUpdateAsset({ assets: [] }, '0.29.0')).toBeNull();
    expect(resolveAndroidUpdateAsset({ assets: [asset(apkName, 0)] }, '0.29.0')).toBeNull();
    expect(
      resolveAndroidUpdateAsset(
        {
          assets: [asset(apkName, 10), { ...asset(apkName, 10), state: 'starter' }],
        },
        '0.29.0',
      ),
    ).toBeNull();
    // A duplicate with the same name is ambiguous even when the other copy is complete.
    expect(
      resolveAndroidUpdateAsset({ assets: [asset(apkName, 10), asset(apkName, 12)] }, '0.29.0'),
    ).toBeNull();
  });

  it('normalizes GitHub digests and sha256sum sidecars', () => {
    const hex = 'E65781CDE7401C9510697BCDBB88D65701984D512F41ADDBA29566591B0CA67E'.toLowerCase();
    expect(normalizeReleaseAssetSha256(`sha256:${hex}`)).toBe(hex);
    expect(normalizeReleaseAssetSha256('sha512:abc')).toBeNull();
    expect(parseSha256Sidecar(`${hex}  MemoFlow-Android-0.28.1.apk\n`)).toEqual([
      { sha256: hex, fileName: 'MemoFlow-Android-0.28.1.apk' },
    ]);
  });

  it('picks the newest complete release of a channel and skips incomplete newer tags', () => {
    const releases = [
      {
        tag_name: 'v0.28.1-nightly.20270103.354',
        draft: false,
        prerelease: true,
        published_at: '2027-01-03T00:00:00Z',
        assets: [{ name: 'SHA256SUMS.txt', size: 10, state: 'uploaded' }],
      },
      {
        tag_name: 'v0.28.1-nightly.20270102.353',
        draft: false,
        prerelease: true,
        published_at: '2027-01-02T00:00:00Z',
        assets: [
          {
            name: 'MemoFlow-Android-0.28.1-nightly.20270102.353.apk',
            size: 100,
            state: 'uploaded',
          },
        ],
      },
      {
        tag_name: 'v0.28.1-nightly.20270101.352',
        draft: false,
        prerelease: true,
        published_at: '2027-01-01T00:00:00Z',
        assets: [
          {
            name: 'MemoFlow-Android-0.28.1-nightly.20270101.352.apk',
            size: 100,
            state: 'uploaded',
          },
        ],
      },
      {
        tag_name: 'v0.28.1',
        draft: false,
        prerelease: false,
        published_at: '2026-12-30T00:00:00Z',
        assets: [{ name: 'MemoFlow-Android-0.28.1.apk', size: 90, state: 'uploaded' }],
      },
    ];
    expect(selectLatestAndroidRelease(releases, 'nightly')?.version).toBe(
      '0.28.1-nightly.20270102.353',
    );
    expect(selectLatestAndroidRelease(releases, 'latest')?.version).toBe('0.28.1');
    expect(selectLatestAndroidRelease([], 'latest')).toBeNull();
  });
});
