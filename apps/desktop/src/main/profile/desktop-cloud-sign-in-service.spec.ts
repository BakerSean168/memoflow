import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesktopCloudSignInService } from './desktop-cloud-sign-in-service';

const signInLogs = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@memoflow/utils/logger', () => ({ createLogger: () => signInLogs }));

vi.mock('../utils/api-config', () => ({
  getApiBaseUrl: () => 'https://api.memo.test/api/v1',
}));

const dataRoots: string[] = [];

afterEach(() => {
  for (const root of dataRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const cloudProfileId = 'p_0123456789abcdef01234567';

const signedInUser = {
  id: 'account-1',
  email: 'person@example.com',
  name: 'Person',
  emailVerified: true,
};

const sessionResponse = {
  user: signedInUser,
  session: { id: 'session-1', expiresAt: '2030-01-01T00:00:00.000Z' },
};

interface SetupOptions {
  profileId?: string;
  profiles?: Array<{ profileId: string; cloudBinding?: { cloudAccountId: string } }>;
}

function setup(fetchImpl: ReturnType<typeof vi.fn>, options: SetupOptions = {}) {
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'cloud-sign-in-'));
  dataRoots.push(dataRoot);
  const profileId = options.profileId ?? cloudProfileId;
  const runtime = {
    registerCloudProfile: vi.fn().mockResolvedValue({ profileId }),
    listProfiles: vi.fn().mockResolvedValue(options.profiles ?? []),
    getSharedResolver: () => ({ roots: { dataRoot } }),
    openProfile: vi.fn().mockResolvedValue({}),
  };
  const sessions = {
    save: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
  };
  const service = new DesktopCloudSignInService(runtime as never, sessions as never, {
    fetchImpl: fetchImpl as unknown as typeof fetch,
    openExternal: vi.fn().mockResolvedValue(undefined),
  });
  return { service, runtime, sessions, dataRoot, profileId };
}

function importMarkerPath(dataRoot: string, profileId: string) {
  return path.join(dataRoot, 'shared', 'profiles', 'import-prompts', `${profileId}.json`);
}

describe('DesktopCloudSignInService', () => {
  it('adopts a browser session without persisting it when remember is off', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(sessionResponse));
    const { service, sessions, runtime } = setup(fetchImpl);
    const result = await service.adoptBrowserToken(
      'browser-desktop-token',
      false,
      new AbortController().signal,
    );
    expect(result).toEqual({ ok: true, data: { profileId: cloudProfileId } });
    expect(sessions.save).toHaveBeenCalledWith(
      cloudProfileId,
      expect.objectContaining({ token: 'browser-desktop-token' }),
      { persist: false },
    );
    expect(runtime.openProfile).toHaveBeenCalledWith(cloudProfileId, undefined, {
      signal: expect.any(AbortSignal),
    });
  });

  it('cancels a credential login when its identity window closes after session resolution', async () => {
    const controller = new AbortController();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json({ token: 'bearer-token', user: signedInUser }))
      .mockResolvedValueOnce(json(sessionResponse))
      .mockResolvedValue(json({}));
    const { service, runtime, sessions } = setup(fetchImpl);
    sessions.save.mockImplementationOnce(async () => {
      controller.abort();
    });

    const result = await service.signIn(
      {
        email: 'person@example.com',
        password: 'cloud-password',
        remember: true,
      },
      controller.signal,
    );

    expect(result).toMatchObject({ ok: false, error: { code: 'SIGN_IN_CANCELLED' } });
    expect(runtime.openProfile).not.toHaveBeenCalled();
    expect(sessions.remove).toHaveBeenCalledWith(cloudProfileId);
  });

  it('revokes a browser handoff cancelled during session resolution', async () => {
    const controller = new AbortController();
    const fetchImpl = vi
      .fn()
      .mockImplementationOnce(async () => {
        controller.abort();
        return json(sessionResponse);
      })
      .mockResolvedValue(json({}));
    const { service, runtime, sessions } = setup(fetchImpl);
    expect(
      await service.adoptBrowserToken('cancelled-token', true, controller.signal),
    ).toMatchObject({ ok: false, error: { code: 'SIGN_IN_CANCELLED' } });
    expect(runtime.registerCloudProfile).not.toHaveBeenCalled();
    expect(sessions.save).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenLastCalledWith(
      'https://api.memo.test/api/auth/sign-out',
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: 'Bearer cancelled-token' }),
      }),
    );
  });

  it('rolls back session persistence if the owning process closes before profile activation', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn().mockResolvedValue(json(sessionResponse));
    const { service, runtime, sessions } = setup(fetchImpl);
    sessions.save.mockImplementationOnce(async () => {
      controller.abort();
    });
    expect(
      await service.adoptBrowserToken('abandoned-token', true, controller.signal),
    ).toMatchObject({ ok: false, error: { code: 'SIGN_IN_CANCELLED' } });
    expect(sessions.remove).toHaveBeenCalledWith(cloudProfileId);
    expect(runtime.openProfile).not.toHaveBeenCalled();
  });

  it('signs in, registers or finds the Profile and persists the session when remembered', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json({ token: 'bearer-token', user: signedInUser }))
      .mockResolvedValueOnce(json(sessionResponse));
    const { service, runtime, sessions } = setup(fetchImpl);

    const result = await service.signIn({
      email: 'person@example.com',
      password: 'cloud-password',
      remember: true,
    });

    expect(result).toEqual({ ok: true, data: { profileId: cloudProfileId } });
    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      'https://api.memo.test/api/auth/sign-in/email',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'content-type': 'application/json',
          origin: 'https://api.memo.test',
          'user-agent': expect.stringMatching(/^MemoFlow Desktop\/.+ \(.+\)$/),
        }),
      }),
    );
    expect(runtime.registerCloudProfile).toHaveBeenCalledWith(
      'account-1',
      'Person',
      'person@example.com',
    );
    expect(sessions.save).toHaveBeenCalledWith(
      cloudProfileId,
      expect.objectContaining({ token: 'bearer-token', sessionId: 'session-1' }),
      { persist: true },
    );
    expect(runtime.openProfile).toHaveBeenCalledWith(cloudProfileId);
  });

  it('leaves an import invitation for a newly adopted cloud Profile', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json({ token: 'bearer-token', user: signedInUser }))
      .mockResolvedValueOnce(json(sessionResponse));
    const { service, dataRoot } = setup(fetchImpl, { profileId: cloudProfileId });

    const result = await service.signIn({
      email: 'person@example.com',
      password: 'cloud-password',
      remember: true,
    });

    expect(result).toEqual({ ok: true, data: { profileId: cloudProfileId } });
    const marker = importMarkerPath(dataRoot, cloudProfileId);
    expect(existsSync(marker)).toBe(true);
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual({
      sourceProfileId: null,
      consumed: false,
    });
  });

  it('does not invite an import when the cloud account already has a Profile', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json({ token: 'bearer-token', user: signedInUser }))
      .mockResolvedValueOnce(json(sessionResponse));
    const { service, dataRoot } = setup(fetchImpl, {
      profileId: cloudProfileId,
      profiles: [{ profileId: cloudProfileId, cloudBinding: { cloudAccountId: signedInUser.id } }],
    });

    await service.signIn({
      email: 'person@example.com',
      password: 'cloud-password',
      remember: true,
    });

    expect(existsSync(importMarkerPath(dataRoot, cloudProfileId))).toBe(false);
  });

  it('keeps the session in process memory only when "remember me" is off', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json({ token: 'bearer-token', user: signedInUser }))
      .mockResolvedValueOnce(json(sessionResponse));
    const { service, sessions } = setup(fetchImpl);

    await service.signIn({
      email: 'person@example.com',
      password: 'cloud-password',
      remember: false,
    });

    expect(sessions.save).toHaveBeenCalledWith(
      cloudProfileId,
      expect.objectContaining({ token: 'bearer-token' }),
      { persist: false },
    );
  });

  it('maps a rejected credential to UNAUTHORIZED without registering a Profile', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json({ code: 'INVALID_EMAIL_OR_PASSWORD' }, 401));
    const { service, runtime, sessions } = setup(fetchImpl);

    const result = await service.signIn({
      email: 'person@example.com',
      password: 'wrong-password',
      remember: true,
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } });
    expect(runtime.registerCloudProfile).not.toHaveBeenCalled();
    expect(sessions.save).not.toHaveBeenCalled();
  });

  it('surfaces a network failure instead of a fake success', async () => {
    const fetchImpl = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed'));
    const { service, runtime } = setup(fetchImpl);

    const result = await service.signIn({
      email: 'person@example.com',
      password: 'cloud-password',
      remember: true,
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR' } });
    expect(runtime.openProfile).not.toHaveBeenCalled();
  });

  it('logs a sanitized transport failure instead of failing silently', async () => {
    signInLogs.warn.mockClear();
    const cause = Object.assign(new Error('getaddrinfo ENOTFOUND api.memo.test'), {
      code: 'ENOTFOUND',
    });
    const fetchImpl = vi
      .fn()
      .mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause }));
    const { service } = setup(fetchImpl);

    const result = await service.signIn({
      email: 'person@example.com',
      password: 'cloud-password',
      remember: true,
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR' } });
    expect(signInLogs.warn).toHaveBeenCalledWith('Cloud sign-in request failed', {
      path: '/sign-in/email',
      errorType: 'TypeError',
      errorCode: 'ENOTFOUND',
    });
    const logged = JSON.stringify(signInLogs.warn.mock.calls);
    expect(logged).not.toContain('api.memo.test');
    expect(logged).not.toContain('cloud-password');
  });

  it('requires email verification when sign-up issues no session token', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json({ token: null, user: signedInUser }));
    const { service, runtime } = setup(fetchImpl);

    const result = await service.signUp({
      email: 'person@example.com',
      password: 'cloud-password',
      remember: true,
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'EMAIL_VERIFICATION_REQUIRED' } });
    expect(runtime.registerCloudProfile).not.toHaveBeenCalled();
  });

  it('rolls the session back when "remember me" cannot be written', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json({ token: 'bearer-token', user: signedInUser }))
      .mockResolvedValueOnce(json(sessionResponse))
      .mockResolvedValueOnce(json({}));
    const { service, runtime, sessions } = setup(fetchImpl);
    sessions.save.mockRejectedValueOnce(new Error('本机安全存储不可用'));

    const result = await service.signIn({
      email: 'person@example.com',
      password: 'cloud-password',
      remember: true,
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'SESSION_PERSIST_FAILED' } });
    expect(sessions.remove).toHaveBeenCalledWith(cloudProfileId);
    expect(runtime.openProfile).not.toHaveBeenCalled();
  });
});
