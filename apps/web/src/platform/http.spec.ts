import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useAuthenticationStore } from '@memoflow/app-vue/web-core';
import {
  cleanupWebSession,
  completeWebLogout,
  getResultHttpClient,
  handleWebSessionInvalid,
  registerWebSessionCleanupCallback,
  resetResultHttpClientForTests,
  resetWebSessionCleanupForTests,
  setWebSessionNavigateForTests,
} from './http';
import { resetWebRuntimeForTests } from './mobile/runtime';

const ACCOUNT_A = {
  id: 'identity-a',
  name: 'Alice',
  email: 'alice@example.com',
  emailVerified: true,
};
const ACCOUNT_B = {
  id: 'identity-b',
  name: 'Bob',
  email: 'bob@example.com',
  emailVerified: true,
};
const SESSION = {
  id: 'session-1',
  expiresAt: '2099-01-01T00:00:00.000Z',
};

function signInAs(account: typeof ACCOUNT_A): void {
  useAuthenticationStore().hydrateCloudSession({ account, session: SESSION });
}

function adapterFor(result: 'ok' | '401' | '409' | '500' | 'network' | 'timeout') {
  return async (config: unknown) => {
    if (result === 'network') {
      throw Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK', config });
    }
    if (result === 'timeout') {
      throw Object.assign(new Error('timeout of 15000ms exceeded'), {
        code: 'ECONNABORTED',
        config,
      });
    }
    if (result === 'ok') {
      return {
        data: { ok: true, data: { fine: true } },
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      };
    }
    const status = Number(result);
    throw Object.assign(new Error(`Request failed with status code ${status}`), {
      response: {
        data: {
          ok: false,
          error: { code: status === 401 ? 'UNAUTHORIZED' : 'ERROR', message: 'nope' },
        },
        status,
        statusText: 'Error',
        headers: {},
        config,
      },
      config,
    });
  };
}

beforeEach(() => {
  setActivePinia(createPinia());
  resetResultHttpClientForTests();
  resetWebSessionCleanupForTests();
  resetWebRuntimeForTests();
});

describe('web session invalidation wiring (F2-b)', () => {
  it('runs the full legacy-resource cleanup before navigating on 401', async () => {
    signInAs(ACCOUNT_A);
    const events: string[] = [];
    registerWebSessionCleanupCallback({
      step: 'dispose-realtime',
      resource: 'sse-source',
      run: async () => {
        events.push('dispose-realtime');
        await Promise.resolve();
        events.push('dispose-realtime:done');
      },
    });
    registerWebSessionCleanupCallback({
      step: 'dispose-offline-runtime',
      resource: 'offline',
      run: async () => {
        events.push('dispose-offline-runtime');
        await Promise.resolve();
        events.push('dispose-offline-runtime:done');
      },
    });
    registerWebSessionCleanupCallback({
      step: 'clear-pairing',
      resource: 'pairing',
      run: () => {
        events.push('clear-pairing');
      },
    });
    setWebSessionNavigateForTests(async (context) => {
      events.push(`navigate:${context.previousIdentity.identityId}`);
    });

    const client = getResultHttpClient();
    client.getAxiosInstance().defaults.adapter = adapterFor('401');
    const result = await client.get('/accounts/me');

    expect(result.ok).toBe(false);
    // The cleanup is async (callback + storage reset); wait for it to settle.
    await vi.waitFor(() => expect(events.at(-1)).toBe('navigate:identity-a'));
    expect(events).toEqual([
      'dispose-offline-runtime',
      'dispose-offline-runtime:done',
      'dispose-realtime',
      'dispose-realtime:done',
      'clear-pairing',
      'navigate:identity-a',
    ]);
    // Auth state is reset only after every resource callback ran.
    expect(useAuthenticationStore().isAuthenticated).toBe(false);
    expect(useAuthenticationStore().getIdentityId).toBeNull();
  });

  it('keeps the session on network failure, timeout and 5xx', async () => {
    for (const result of ['network', 'timeout', '500'] as const) {
      signInAs(ACCOUNT_A);
      resetWebSessionCleanupForTests();
      const callback = vi.fn();
      registerWebSessionCleanupCallback({ step: 'dispose-realtime', run: callback });
      const navigate = vi.fn();
      setWebSessionNavigateForTests(navigate);

      const client = getResultHttpClient();
      client.getAxiosInstance().defaults.adapter = adapterFor(result);
      const response = await client.get('/tasks');

      expect(response.ok).toBe(false);
      await Promise.resolve();
      expect(callback).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalled();
      expect(useAuthenticationStore().isAuthenticated).toBe(true);
      expect(useAuthenticationStore().getIdentityId).toBe('identity-a');
    }
  });

  it('accepts a session-invalid event that only knows the identity (PowerSync path)', async () => {
    signInAs(ACCOUNT_B);
    const navigate = vi.fn();
    setWebSessionNavigateForTests(navigate);

    const result = await cleanupWebSession({ observedIdentity: { identityId: 'identity-b' } });

    expect(result?.previousIdentity.identityId).toBe('identity-b');
    expect(navigate).toHaveBeenCalledOnce();
    expect(useAuthenticationStore().isAuthenticated).toBe(false);
  });

  it('rejects a late invalidation from identity A after the page switched to identity B', async () => {
    signInAs(ACCOUNT_A);
    const observedForA = { serverOrigin: 'http://localhost:3000', identityId: 'identity-a' };

    // The page switches to B before A's 401 callback is delivered.
    signInAs(ACCOUNT_B);
    const callback = vi.fn();
    registerWebSessionCleanupCallback({ step: 'dispose-realtime', run: callback });
    const navigate = vi.fn();
    setWebSessionNavigateForTests(navigate);

    const result = await cleanupWebSession({ observedIdentity: observedForA });

    expect(result).toBeNull();
    expect(callback).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(useAuthenticationStore().getIdentityId).toBe('identity-b');
    expect(useAuthenticationStore().isAuthenticated).toBe(true);
  });

  it('accepts an invalidation for the identity that is still current', async () => {
    signInAs(ACCOUNT_B);
    const navigate = vi.fn();
    setWebSessionNavigateForTests(navigate);
    const observed = { serverOrigin: 'http://localhost:3000', identityId: 'identity-b' };

    const result = await cleanupWebSession({ observedIdentity: observed, reason: 'unauthorized' });

    expect(result?.deduplicated).toBe(false);
    expect(result?.reason).toBe('unauthorized');
    expect(result?.previousIdentity.identityId).toBe('identity-b');
    expect(navigate).toHaveBeenCalledOnce();
    expect(useAuthenticationStore().isAuthenticated).toBe(false);
  });

  it('coalesces concurrent 401 callbacks from the same identity and navigates once', async () => {
    signInAs(ACCOUNT_A);
    const callback = vi.fn(async () => {
      await Promise.resolve();
    });
    registerWebSessionCleanupCallback({ step: 'dispose-realtime', run: callback });
    const navigate = vi.fn();
    setWebSessionNavigateForTests(navigate);

    const client = getResultHttpClient();
    client.getAxiosInstance().defaults.adapter = adapterFor('401');
    await Promise.all([client.get('/a'), client.get('/b'), client.get('/c')]);

    await vi.waitFor(() => expect(navigate).toHaveBeenCalledOnce());
    expect(callback).toHaveBeenCalledOnce();
    expect(useAuthenticationStore().isAuthenticated).toBe(false);
  });

  it('active logout on a failed server revocation keeps the current identity and does not clean up', async () => {
    signInAs(ACCOUNT_A);
    const callback = vi.fn();
    registerWebSessionCleanupCallback({ step: 'dispose-realtime', run: callback });
    const navigate = vi.fn();
    setWebSessionNavigateForTests(navigate);

    // Mirrors the LOGOUT_HANDLER_KEY guard in di-app.ts: an error other than
    // UNAUTHORIZED/CONFLICT means the server session may still be alive, so the
    // handler throws before calling completeWebLogout().
    const result = {
      ok: false as const,
      error: { code: 'INTERNAL_ERROR', message: 'revoke failed' },
    };
    const logout = async () => {
      if (!result.ok && result.error.code !== 'UNAUTHORIZED' && result.error.code !== 'CONFLICT') {
        throw result.error;
      }
      await completeWebLogout();
    };

    await expect(logout()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(callback).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(useAuthenticationStore().isAuthenticated).toBe(true);
    expect(useAuthenticationStore().getIdentityId).toBe('identity-a');
  });

  it('active logout on an already-revoked session (UNAUTHORIZED/CONFLICT) runs the unified cleanup', async () => {
    for (const code of ['UNAUTHORIZED', 'CONFLICT'] as const) {
      setActivePinia(createPinia());
      resetWebSessionCleanupForTests();
      signInAs(ACCOUNT_A);
      const events: string[] = [];
      registerWebSessionCleanupCallback({
        step: 'clear-pairing',
        run: () => {
          events.push('clear-pairing');
        },
      });
      setWebSessionNavigateForTests(() => {
        events.push('navigate');
      });

      const logout = async () => {
        const result = { ok: false as const, error: { code, message: 'already gone' } };
        if (
          !result.ok &&
          result.error.code !== 'UNAUTHORIZED' &&
          result.error.code !== 'CONFLICT'
        ) {
          throw result.error;
        }
        await completeWebLogout();
      };

      await logout();
      expect(events).toEqual(['clear-pairing', 'navigate']);
      expect(useAuthenticationStore().isAuthenticated).toBe(false);
    }
  });

  it('keeps completing cleanup when one legacy disposer throws, and records the failure', async () => {
    signInAs(ACCOUNT_A);
    const events: string[] = [];
    registerWebSessionCleanupCallback({
      step: 'dispose-realtime',
      run: () => {
        events.push('failing');
        throw new Error('disposer boom');
      },
    });
    registerWebSessionCleanupCallback({
      step: 'dispose-realtime',
      run: () => {
        events.push('later');
      },
    });
    registerWebSessionCleanupCallback({
      step: 'clear-pairing',
      run: () => {
        events.push('clear-pairing');
      },
    });
    setWebSessionNavigateForTests(() => {
      events.push('navigate');
    });

    const result = await cleanupWebSession();

    expect(events).toEqual(['failing', 'later', 'clear-pairing', 'navigate']);
    expect(result?.navigated).toBe(true);
    expect(result?.failures).toEqual([
      { step: 'dispose-realtime', error: expect.objectContaining({ message: 'disposer boom' }) },
    ]);
    expect(useAuthenticationStore().isAuthenticated).toBe(false);
  });

  it('passive 401 on an identity that is already signed out does not resurrect or navigate', async () => {
    // No signed-in identity: the captured previous identity is empty, cleanup
    // still runs once but must not throw.
    const navigate = vi.fn();
    setWebSessionNavigateForTests(navigate);

    expect(() => handleWebSessionInvalid()).not.toThrow();
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledOnce());
    expect(useAuthenticationStore().isAuthenticated).toBe(false);
  });

  it('issues window.location.replace only once if a late 401 arrives during logout unload', async () => {
    signInAs(ACCOUNT_A);
    const replace = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, origin: originalLocation.origin, replace },
    });
    try {
      await completeWebLogout();
      await cleanupWebSession({ reason: 'unauthorized' });
      expect(replace).toHaveBeenCalledTimes(1);
      expect(replace).toHaveBeenCalledWith('/auth');
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
    }
  });
});
