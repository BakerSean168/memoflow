import { describe, expect, it } from 'vitest';
import { fetchLatestMobileRelease, isGithubFetchFailure } from './github';
import { isAllowedUpdateUrl } from './native';

function fakeResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

function release(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tag_name: 'v0.29.0',
    name: 'MemoFlow 0.29.0',
    body: 'Notes',
    draft: false,
    prerelease: false,
    published_at: '2027-01-02T00:00:00Z',
    html_url: 'https://github.com/BakerSean168/memoflow/releases/tag/v0.29.0',
    assets: [
      {
        name: 'MemoFlow-Android-0.29.0.apk',
        size: 100,
        state: 'uploaded',
        digest: 'sha256:' + 'a'.repeat(64),
        browser_download_url:
          'https://github.com/BakerSean168/memoflow/releases/download/v0.29.0/MemoFlow-Android-0.29.0.apk',
      },
      {
        name: 'MemoFlow-Android-0.29.0.apk.sha256',
        size: 115,
        state: 'uploaded',
        browser_download_url:
          'https://github.com/BakerSean168/memoflow/releases/download/v0.29.0/MemoFlow-Android-0.29.0.apk.sha256',
      },
    ],
    ...overrides,
  };
}

describe('isAllowedUpdateUrl', () => {
  it('accepts GitHub release download hosts', () => {
    expect(isAllowedUpdateUrl('https://github.com/a/b/releases/download/t/x.apk')).toBe(true);
    expect(isAllowedUpdateUrl('https://objects.githubusercontent.com/x.apk')).toBe(true);
    expect(isAllowedUpdateUrl('https://release-assets.githubusercontent.com/x.apk')).toBe(true);
  });

  it('rejects foreign hosts and non-http schemes', () => {
    expect(isAllowedUpdateUrl('https://evil.example.com/x.apk')).toBe(false);
    expect(isAllowedUpdateUrl('file:///etc/passwd')).toBe(false);
    expect(isAllowedUpdateUrl('javascript:alert(1)')).toBe(false);
    expect(isAllowedUpdateUrl('not a url')).toBe(false);
  });
});

describe('fetchLatestMobileRelease', () => {
  it('selects the stable release on the stable channel and maps asset URLs', async () => {
    const result = await fetchLatestMobileRelease('stable', {
      fetchImpl: (() => Promise.resolve(fakeResponse([release()]))) as unknown as typeof fetch,
    });
    expect(result?.version).toBe('0.29.0');
    expect(result?.channel).toBe('stable');
    expect(result?.assetUrl).toContain('MemoFlow-Android-0.29.0.apk');
    expect(result?.checksumUrl).toContain('.apk.sha256');
    expect(result?.checksumSha256).toBe('a'.repeat(64));
  });

  it('ignores stable releases when following the nightly channel', async () => {
    const result = await fetchLatestMobileRelease('nightly', {
      fetchImpl: (() => Promise.resolve(fakeResponse([release()]))) as unknown as typeof fetch,
    });
    expect(result).toBeNull();
  });

  it('classifies a transport failure as network-unavailable', async () => {
    const error = await fetchLatestMobileRelease('stable', {
      fetchImpl: (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch,
    }).catch((caught) => caught);
    expect(isGithubFetchFailure(error)).toBe(true);
    expect((error as { code: string }).code).toBe('network-unavailable');
  });

  it('classifies a non-OK response as feed-unavailable', async () => {
    const error = await fetchLatestMobileRelease('stable', {
      fetchImpl: (() => Promise.resolve(fakeResponse([], false, 500))) as unknown as typeof fetch,
    }).catch((caught) => caught);
    expect(isGithubFetchFailure(error)).toBe(true);
    expect((error as { code: string }).code).toBe('feed-unavailable');
  });
});
