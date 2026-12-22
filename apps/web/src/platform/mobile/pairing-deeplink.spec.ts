import { afterEach, describe, expect, it, vi } from 'vitest';
import { PAIRING_INVITE_PREFIX, parsePairingInviteUri, type PairingInvite } from './pairing-invite';
import {
  PAIRING_AI_GUIDE_LOCATION,
  createPairingDeepLinkController,
  createPairingDeepLinkPort,
  isPairingDeepLink,
  resolvePairingDeepLink,
  startCapacitorPairingDeepLink,
} from './pairing-deeplink';

const NOW = Date.parse('2026-12-23T12:00:00.000Z');

function base64Url(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    baseUrl: 'http://192.168.1.20:4001',
    environmentId: 'environment-a',
    identityId: 'identity-a',
    profileId: 'profile-a',
    grantId: 'grant-a',
    credential: 'pairing-credential-a',
    label: 'My Desktop',
    expiresAt: '2026-12-23T12:05:00.000Z',
    ...overrides,
  };
}

function codeFor(value: unknown): string {
  return `${PAIRING_INVITE_PREFIX}${base64Url(value)}`;
}

function deepLinkFor(code: string): string {
  return `memoflow://pair?code=${encodeURIComponent(code)}`;
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
  vi.restoreAllMocks();
});

describe('pairing deep link extraction and validation', () => {
  it('extracts and validates a legal memoflow://pair?code=... link', () => {
    const code = codeFor(payload());
    const uri = deepLinkFor(code);

    expect(isPairingDeepLink(uri)).toBe(true);
    const outcome = resolvePairingDeepLink(uri, { now: NOW });
    expect(outcome.kind).toBe('accepted');
    if (outcome.kind !== 'accepted') throw new Error('expected accepted');
    expect(outcome.invite).toMatchObject({
      version: 1,
      baseUrl: 'http://192.168.1.20:4001',
      environmentId: 'environment-a',
      identityId: 'identity-a',
      profileId: 'profile-a',
      grantId: 'grant-a',
      credential: 'pairing-credential-a',
      label: 'My Desktop',
    });
    // Same result as the existing strict parser path.
    expect(parsePairingInviteUri(uri, { now: NOW })).toEqual({ ok: true, invite: outcome.invite });
  });

  it.each([
    'memoflow://auth/device-complete',
    'memoflow://other?code=MFPAIR1:abc',
    'https://example.test/pair?code=MFPAIR1:abc',
    'memoflow://pairing?code=MFPAIR1:abc',
    'not a uri',
    '',
    null,
    undefined,
    42,
  ])('ignores non-pair deep link %p', (uri) => {
    expect(isPairingDeepLink(uri)).toBe(false);
    expect(resolvePairingDeepLink(uri, { now: NOW })).toEqual({ kind: 'ignored' });
  });

  it('rejects a pair link with a missing code', () => {
    for (const uri of ['memoflow://pair', 'memoflow://pair?code=', 'memoflow://pair?other=1']) {
      const outcome = resolvePairingDeepLink(uri, { now: NOW });
      expect(outcome.kind).toBe('failed');
      if (outcome.kind !== 'failed') throw new Error('expected failed');
      expect(outcome.failure.kind).toBe('format');
    }
  });

  it('rejects a tampered invite code', () => {
    const tampered = `memoflow://pair?code=${encodeURIComponent('MFPAIR2:abc')}`;
    const outcome = resolvePairingDeepLink(tampered, { now: NOW });
    expect(outcome.kind).toBe('failed');
    if (outcome.kind !== 'failed') throw new Error('expected failed');
    expect(outcome.failure.kind).toBe('format');

    const brokenBase64 = `memoflow://pair?code=${encodeURIComponent('MFPAIR1:!!!')}`;
    const broken = resolvePairingDeepLink(brokenBase64, { now: NOW });
    expect(broken.kind).toBe('failed');
    if (broken.kind === 'failed') expect(broken.failure.kind).toBe('format');
  });

  it('rejects an expired invite and reports the expired class', () => {
    const uri = deepLinkFor(codeFor(payload({ expiresAt: '2026-12-23T11:59:59.000Z' })));
    const outcome = resolvePairingDeepLink(uri, { now: NOW });
    expect(outcome.kind).toBe('failed');
    if (outcome.kind !== 'failed') throw new Error('expected failed');
    expect(outcome.failure).toEqual({ kind: 'expired' });
  });

  it('rejects an invite with missing required fields', () => {
    const missing = payload();
    delete missing.grantId;
    const outcome = resolvePairingDeepLink(deepLinkFor(codeFor(missing)), { now: NOW });
    expect(outcome.kind).toBe('failed');
    if (outcome.kind !== 'failed') throw new Error('expected failed');
    expect(outcome.failure).toEqual({ kind: 'missing-fields', field: 'grantId' });
  });
});

describe('pairing deep link controller', () => {
  function controllerDeps() {
    const save = vi.fn(async (_invite: PairingInvite, _profile?: string) => undefined);
    const notify = vi.fn();
    const navigate = vi.fn();
    return { save, notify, navigate, getProfile: () => 'identity-a' };
  }

  it('stores a legal invite and navigates to the AI guide as connecting', async () => {
    const deps = controllerDeps();
    const controller = createPairingDeepLinkController({
      store: { save: deps.save },
      notify: deps.notify,
      navigate: deps.navigate,
      now: () => NOW,
      getProfile: deps.getProfile,
    });

    const outcome = await controller.handle(deepLinkFor(codeFor(payload())));
    expect(outcome.kind).toBe('accepted');
    expect(deps.save).toHaveBeenCalledTimes(1);
    expect(deps.save).toHaveBeenCalledWith(
      expect.objectContaining({ credential: 'pairing-credential-a', label: 'My Desktop' }),
      'identity-a',
    );
    expect(deps.notify).toHaveBeenCalledWith({ kind: 'stored' });
    expect(deps.navigate).toHaveBeenCalledTimes(1);
    expect(PAIRING_AI_GUIDE_LOCATION).toEqual({ path: '/', query: { section: 'ai' } });
  });

  it('surfaces parse failures through the guide page instead of swallowing them', async () => {
    const deps = controllerDeps();
    const controller = createPairingDeepLinkController({
      store: { save: deps.save },
      notify: deps.notify,
      navigate: deps.navigate,
      now: () => NOW,
    });

    await controller.handle(deepLinkFor(codeFor(payload({ expiresAt: '2026-01-01T00:00:00Z' }))));
    expect(deps.save).not.toHaveBeenCalled();
    expect(deps.notify).toHaveBeenCalledWith({ kind: 'failed', failure: { kind: 'expired' } });
    expect(deps.navigate).toHaveBeenCalledTimes(1);
  });

  it('reports a storage failure as an explicit failure and never navigates silently', async () => {
    const deps = controllerDeps();
    const save = vi.fn(async () => {
      throw new Error('secure store unavailable');
    });
    const controller = createPairingDeepLinkController({
      store: { save },
      notify: deps.notify,
      navigate: deps.navigate,
      now: () => NOW,
    });

    const outcome = await controller.handle(deepLinkFor(codeFor(payload())));
    expect(outcome).toEqual({ kind: 'failed', failure: { kind: 'format' } });
    expect(deps.notify).toHaveBeenCalledWith({ kind: 'failed', failure: { kind: 'format' } });
    expect(deps.navigate).toHaveBeenCalledTimes(1);
  });

  it('does nothing for non-pair deep links', async () => {
    const deps = controllerDeps();
    const controller = createPairingDeepLinkController({
      store: { save: deps.save },
      notify: deps.notify,
      navigate: deps.navigate,
    });

    const outcome = await controller.handle('memoflow://auth/device-complete');
    expect(outcome).toEqual({ kind: 'ignored' });
    expect(deps.save).not.toHaveBeenCalled();
    expect(deps.notify).not.toHaveBeenCalled();
    expect(deps.navigate).not.toHaveBeenCalled();
  });
});

describe('Capacitor cold and warm start dispatch', () => {
  function installAppPlugin(launchUrl?: string) {
    const listeners = new Map<string, (event: { url?: string }) => void>();
    const addListener = vi.fn((eventName: string, listener: (event: { url?: string }) => void) => {
      listeners.set(eventName, listener);
      return { remove: vi.fn() };
    });
    const getLaunchUrl = vi.fn(async () => (launchUrl ? { url: launchUrl } : null));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { App: { addListener, getLaunchUrl } },
    });
    return { addListener, getLaunchUrl, listeners };
  }

  it('handles the cold-start launch URL via getLaunchUrl', async () => {
    const uri = deepLinkFor(codeFor(payload()));
    const plugin = installAppPlugin(uri);
    const save = vi.fn(async () => undefined);
    const notify = vi.fn();
    const navigate = vi.fn();

    const handle = startCapacitorPairingDeepLink({
      store: { save },
      notify,
      navigate,
      now: () => NOW,
    });
    await flushMicrotasks();

    expect(plugin.getLaunchUrl).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({ kind: 'stored' });
    expect(navigate).toHaveBeenCalledTimes(1);
    handle.stop();
  });

  it('handles a warm-start appUrlOpen event and ignores unrelated links', async () => {
    const plugin = installAppPlugin();
    const save = vi.fn(async () => undefined);
    const notify = vi.fn();
    const navigate = vi.fn();

    startCapacitorPairingDeepLink({
      store: { save },
      notify,
      navigate,
      now: () => NOW,
    });
    const appUrlOpen = plugin.listeners.get('appUrlOpen');
    expect(appUrlOpen).toBeDefined();
    appUrlOpen?.({ url: 'memoflow://auth/device-complete' });
    await flushMicrotasks();
    expect(save).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();

    appUrlOpen?.({ url: deepLinkFor(codeFor(payload())) });
    await flushMicrotasks();
    expect(save).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({ kind: 'stored' });
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('is a no-op on the plain web lane without the Capacitor App plugin', async () => {
    const save = vi.fn(async () => undefined);
    const handle = startCapacitorPairingDeepLink({
      store: { save },
      notify: vi.fn(),
      navigate: vi.fn(),
    });
    await flushMicrotasks();
    expect(save).not.toHaveBeenCalled();
    handle.stop();
  });
});

describe('pairing deep link port', () => {
  it('keeps events emitted before mounting and delivers events to subscribers', () => {
    const port = createPairingDeepLinkPort();
    port.notify({ kind: 'failed', failure: { kind: 'expired' } });
    expect(port.take()).toEqual({ kind: 'failed', failure: { kind: 'expired' } });
    expect(port.take()).toBeNull();

    const received: string[] = [];
    const unsubscribe = port.subscribe((event) => received.push(event.kind));
    port.notify({ kind: 'stored' });
    expect(received).toEqual(['stored']);
    expect(port.take()).toBeNull();
    unsubscribe();
    port.notify({ kind: 'stored' });
    expect(port.take()).toEqual({ kind: 'stored' });
  });
});
