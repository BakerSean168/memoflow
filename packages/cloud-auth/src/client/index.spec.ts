import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudAuthChannels } from '@memoflow/desktop-contracts';
import { createCloudAuthHttpClient, createCloudAuthIpcClient } from './index';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('CloudAuthHttpClient', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('restores the real Better Auth session after email sign-in', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          token: 'bearer-token',
          user: { id: 'user-1', email: 'user@example.com', name: 'User', emailVerified: true },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          user: { id: 'user-1', email: 'user@example.com', name: 'User', emailVerified: true },
          session: { id: 'session-1', expiresAt: '2030-01-01T00:00:00.000Z' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const result = await createCloudAuthHttpClient({
      baseUrl: 'https://memo.test',
    }).signIn({ email: 'user@example.com', password: 'secret-password' });

    expect(result).toEqual({
      ok: true,
      data: {
        account: { id: 'user-1', email: 'user@example.com', name: 'User', emailVerified: true },
        session: { id: 'session-1', expiresAt: '2030-01-01T00:00:00.000Z' },
        requiresEmailVerification: false,
      },
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://memo.test/api/auth/get-session',
      expect.objectContaining({ credentials: 'include', method: 'GET' }),
    );
  });

  it('returns verification-required registration without inventing a session', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({
          token: null,
          user: { id: 'user-2', email: 'new@example.com', name: 'New', emailVerified: false },
        }),
      ),
    );

    const result = await createCloudAuthHttpClient({
      baseUrl: 'https://memo.test',
    }).signUp({ email: 'new@example.com', password: 'secret-password', name: 'New' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.session).toBeNull();
    expect(result.data.requiresEmailVerification).toBe(true);
  });

  it('uses the selected origin for bundled registration and email callback', async () => {
    const request = vi.fn().mockResolvedValue(
      jsonResponse({
        token: null,
        user: { id: 'u', email: 'u@test.org', name: 'U', emailVerified: false },
      }),
    );
    vi.stubGlobal('fetch', request);
    await createCloudAuthHttpClient({
      baseUrlProvider: () => 'https://self.example.com',
      credentials: 'omit',
    }).signUp({ email: 'u@test.org', password: 'password' });
    expect(request).toHaveBeenCalledWith(
      'https://self.example.com/api/auth/sign-up/email',
      expect.objectContaining({
        credentials: 'omit',
        body: expect.stringContaining('https://self.example.com/auth'),
      }),
    );
  });

  it('distinguishes an unrecognized bundled Bearer session from pending email verification', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          token: 'new-session',
          user: { id: 'u', email: 'u@test.org', name: 'U', emailVerified: false },
        }),
      )
      .mockResolvedValueOnce(jsonResponse(null));
    vi.stubGlobal('fetch', request);
    let saved: string | null = null;
    const client = createCloudAuthHttpClient({
      baseUrl: 'https://self.example.com',
      credentials: 'omit',
      tokenProvider: { getAccessToken: () => saved },
      onTokenReceived: (token) => {
        saved = token;
      },
    });
    const result = await client.signUp({ email: 'u@test.org', password: 'password' });
    expect(request).toHaveBeenLastCalledWith(
      'https://self.example.com/api/auth/get-session',
      expect.objectContaining({
        headers: { authorization: 'Bearer new-session' },
        credentials: 'omit',
      }),
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'SESSION_NOT_FOUND' } });
  });

  it('maps unauthorized and network failures without exposing transport details', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ message: 'Invalid password' }, 401))
      .mockRejectedValueOnce(new Error('offline'));
    vi.stubGlobal('fetch', fetchMock);
    const client = createCloudAuthHttpClient({ baseUrl: 'https://memo.test' });

    await expect(
      client.signIn({ email: 'user@example.com', password: 'bad-password' }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'UNAUTHORIZED', message: 'Invalid credentials' },
    });
    await expect(client.getSession()).resolves.toMatchObject({
      ok: false,
      error: { code: 'NETWORK_ERROR' },
    });
  });

  it.each([
    {
      status: 400,
      providerCode: 'INVALID_PASSWORD',
      providerMessage: 'Password invalid',
      expectedCode: 'UNAUTHORIZED',
      expectedMessage: 'Current password is incorrect',
    },
    {
      status: 401,
      providerCode: 'INVALID_EMAIL_OR_PASSWORD',
      providerMessage: 'Invalid email or password',
      expectedCode: 'UNAUTHORIZED',
      expectedMessage: 'Invalid credentials',
    },
    {
      status: 403,
      providerCode: 'EMAIL_NOT_VERIFIED',
      providerMessage: 'Email not verified',
      expectedCode: 'EMAIL_VERIFICATION_REQUIRED',
      expectedMessage: 'Email verification required',
    },
    {
      status: 422,
      providerCode: 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL',
      providerMessage: 'User already exists. Please use another email.',
      expectedCode: 'USER_ALREADY_EXISTS',
      expectedMessage: 'Account already exists',
    },
  ])(
    'projects Better Auth $providerCode into MemoFlow $expectedCode',
    async ({ status, providerCode, providerMessage, expectedCode, expectedMessage }) => {
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValue(
            jsonResponse({ code: providerCode, message: providerMessage }, status),
          ),
      );

      const result = await createCloudAuthHttpClient({
        baseUrl: 'https://memo.test',
      }).signIn({ email: 'user@example.com', password: 'wrong-or-unverified' });

      expect(result).toMatchObject({
        ok: false,
        error: { code: expectedCode, message: expectedMessage },
      });
      expect(result).not.toHaveProperty('data.requiresEmailVerification');
      expect(JSON.stringify(result)).not.toContain(providerCode);
      expect(JSON.stringify(result)).not.toContain(providerMessage);
    },
  );

  it('claims and approves a device authorization through the Web cookie session', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ user_code: 'ABCD1234', status: 'pending' }))
      .mockResolvedValueOnce(jsonResponse({ success: true }));
    vi.stubGlobal('fetch', fetchMock);
    const client = createCloudAuthHttpClient({ baseUrl: 'https://memo.test' });

    await expect(client.getDeviceAuthorization('ABCD-1234')).resolves.toEqual({
      ok: true,
      data: { userCode: 'ABCD1234', status: 'pending' },
    });
    await expect(client.approveDeviceAuthorization('ABCD1234')).resolves.toMatchObject({
      ok: true,
    });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://memo.test/api/auth/device?user_code=ABCD-1234',
      expect.objectContaining({ credentials: 'include', method: 'GET' }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://memo.test/api/auth/device/approve',
      expect.objectContaining({ body: JSON.stringify({ userCode: 'ABCD1234' }) }),
    );
  });
  it('binds account security to the acting identity and treats a conflict as a stale session', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ code: 'CONFLICT', message: 'switched' }, 409));
    vi.stubGlobal('fetch', fetchMock);
    const onUnauthorized = vi.fn();
    const client = createCloudAuthHttpClient({
      baseUrl: 'https://memo.test',
      expectedIdentityProvider: () => 'user-a',
      onUnauthorized,
    });

    const result = await client.changePassword({
      currentPassword: 'old-password',
      newPassword: 'new-password',
      verificationToken: 'v'.repeat(43),
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      headers: expect.objectContaining({ 'x-memoflow-expected-identity': 'user-a' }),
    });
    expect(onUnauthorized).toHaveBeenCalledOnce();
  });

  it('binds sign-out to the acting identity', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ success: true }));
    vi.stubGlobal('fetch', fetchMock);
    await createCloudAuthHttpClient({
      baseUrl: 'https://memo.test',
      expectedIdentityProvider: () => 'user-a',
    }).signOut();

    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      headers: expect.objectContaining({ 'x-memoflow-expected-identity': 'user-a' }),
    });
  });

  it('routes verification and password mutation through the account security endpoints', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          challengeId: '00000000-0000-4000-8000-000000000000',
          retryAfterSeconds: 60,
          expiresInSeconds: 600,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ verificationToken: 'v'.repeat(43) }))
      .mockResolvedValueOnce(jsonResponse({ status: true }));
    vi.stubGlobal('fetch', fetchMock);
    const client = createCloudAuthHttpClient({ baseUrl: 'https://memo.test' });

    await client.requestAccountVerification('change-email');
    await client.verifyAccountVerification({
      purpose: 'change-email',
      challengeId: '00000000-0000-4000-8000-000000000000',
      code: '123456',
    });
    await client.changePassword({
      currentPassword: 'old-password',
      newPassword: 'new-password',
      verificationToken: 'v'.repeat(43),
    });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://memo.test/api/auth/account-security/request-verification',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ purpose: 'change-email' }),
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://memo.test/api/auth/account-security/verify-email-code',
      expect.objectContaining({
        body: JSON.stringify({
          purpose: 'change-email',
          challengeId: '00000000-0000-4000-8000-000000000000',
          code: '123456',
        }),
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      'https://memo.test/api/auth/account-security/change-password',
      expect.objectContaining({
        body: JSON.stringify({
          currentPassword: 'old-password',
          newPassword: 'new-password',
          verificationToken: 'v'.repeat(43),
        }),
      }),
    );
  });
});

describe('CloudAuthIpcClient', () => {
  it('uses the provider-neutral Desktop cloud connection channels', async () => {
    const invoke = vi.fn().mockResolvedValue({ ok: true, data: undefined });
    const client = createCloudAuthIpcClient({ invoke } as never);

    await client.beginCloudConnection({ intent: 'add_account' });
    await client.getCurrentCloudConnection();
    await client.getCloudConnectionStatus('attempt-1');
    await client.cancelCloudConnection('attempt-1');

    expect(invoke).toHaveBeenNthCalledWith(1, CloudAuthChannels.CLOUD_CONNECTION_BEGIN, {
      intent: 'add_account',
    });
    expect(invoke).toHaveBeenNthCalledWith(2, CloudAuthChannels.CLOUD_CONNECTION_CURRENT);
    expect(invoke).toHaveBeenNthCalledWith(3, CloudAuthChannels.CLOUD_CONNECTION_STATUS, {
      attemptId: 'attempt-1',
    });
    expect(invoke).toHaveBeenNthCalledWith(4, CloudAuthChannels.CLOUD_CONNECTION_CANCEL, {
      attemptId: 'attempt-1',
    });
  });

  it('forwards account security actions through the IPC channel', async () => {
    const invoke = vi.fn().mockResolvedValue({ ok: true, data: undefined });
    const client = createCloudAuthIpcClient({ invoke } as never);

    await client.requestAccountVerification('change-password');
    await client.verifyAccountVerification({
      purpose: 'change-password',
      challengeId: '00000000-0000-4000-8000-000000000000',
      code: '123456',
    });
    await client.changePassword({
      currentPassword: 'old-password',
      newPassword: 'new-password',
      verificationToken: 'v'.repeat(43),
    });

    expect(invoke).toHaveBeenNthCalledWith(1, CloudAuthChannels.ACCOUNT_SECURITY, {
      action: 'request-verification',
      purpose: 'change-password',
    });
    expect(invoke).toHaveBeenNthCalledWith(2, CloudAuthChannels.ACCOUNT_SECURITY, {
      action: 'verify-email-code',
      purpose: 'change-password',
      challengeId: '00000000-0000-4000-8000-000000000000',
      code: '123456',
    });
    expect(invoke).toHaveBeenNthCalledWith(3, CloudAuthChannels.ACCOUNT_SECURITY, {
      action: 'change-password',
      currentPassword: 'old-password',
      newPassword: 'new-password',
      verificationToken: 'v'.repeat(43),
    });
  });
});
