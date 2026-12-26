import { describe, expect, it, vi } from 'vitest';
import {
  MobilePowerSyncConnector,
  MobilePowerSyncSessionInvalid,
  isMobilePowerSyncSessionInvalid,
  type MobilePowerSyncSessionInvalidEvent,
} from './connector';

vi.mock('@memoflow/shared-primitives', () => ({
  sha256Hex: vi.fn(async (value: string) => {
    // Deterministic 64-hex digest; the exact value is irrelevant to these tests.
    let hash = 0;
    for (let i = 0; i < value.length; i += 1) hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
    return hash.toString(16).padStart(64, '0');
  }),
}));

interface CrudEntry {
  toJSON(): Record<string, unknown>;
}

function transactionFixture() {
  const complete = vi.fn(async () => undefined);
  const crud: CrudEntry[] = [
    {
      toJSON: () => ({
        op: 'PUT',
        type: 'tasks',
        id: 'task-1',
        op_id: 1,
        tx_id: 1,
        data: { id: 'task-1', title: 'draft' },
      }),
    },
  ];
  return {
    complete,
    transaction: {
      transactionId: 1,
      crud,
      complete,
    },
  };
}

function databaseFixture() {
  const tx = transactionFixture();
  return {
    tx,
    database: {
      getClientId: async () => 'client-1',
      async *getCrudTransactions() {
        yield tx.transaction;
      },
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createConnector(
  fetchImpl: typeof fetch,
  options: {
    onSessionInvalid?: (event: MobilePowerSyncSessionInvalidEvent) => void;
    identityId?: string | null;
    timeoutMs?: number;
  } = {},
) {
  return new MobilePowerSyncConnector({
    apiBaseUrl: 'https://self.example.com/api/v1',
    getAccessToken: async () => 'token-a',
    guardedTables: new Set(['tasks']),
    fetchImpl,
    timeoutMs: options.timeoutMs ?? 50,
    ...(options.onSessionInvalid ? { onSessionInvalid: options.onSessionInvalid } : {}),
    getIdentityId: () => options.identityId ?? 'identity-a',
  });
}

describe('MobilePowerSyncConnector explicit session invalidation', () => {
  it('notifies an explicit session-invalid event when /powersync/token returns 401', async () => {
    const events: MobilePowerSyncSessionInvalidEvent[] = [];
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({}, 401));
    const connector = createConnector(fetchImpl, {
      onSessionInvalid: (event) => events.push(event),
      identityId: 'identity-a',
    });

    await expect(connector.fetchCredentials()).rejects.toSatisfy(isMobilePowerSyncSessionInvalid);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      operation: 'fetch-credentials',
      identityId: 'identity-a',
    });
    expect(new MobilePowerSyncSessionInvalid('upload', 'HTTP 401').status).toBe(401);
  });

  it('notifies an explicit session-invalid event when the CRUD upload returns 401 and keeps queued edits', async () => {
    const events: MobilePowerSyncSessionInvalidEvent[] = [];
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({}, 401));
    const connector = createConnector(fetchImpl, {
      onSessionInvalid: (event) => events.push(event),
    });
    const { database, tx } = databaseFixture();

    await expect(
      connector.uploadData(database as unknown as Parameters<typeof connector.uploadData>[0]),
    ).rejects.toMatchObject({ name: 'MobilePowerSyncSessionInvalid', status: 401 });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ operation: 'upload', identityId: 'identity-a' });
    // A rejected upload never marks the local transaction complete.
    expect(tx.complete).not.toHaveBeenCalled();
  });

  it.each([
    ['offline network error', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['timeout', () => Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))],
    ['5xx', () => Promise.resolve(new Response('oops', { status: 503 }))],
  ])('keeps retrying without notifying on %s', async (_label, response) => {
    const onSessionInvalid = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>(response as unknown as () => Promise<Response>);
    const connector = createConnector(fetchImpl, { onSessionInvalid });

    await expect(connector.fetchCredentials()).rejects.not.toSatisfy(
      isMobilePowerSyncSessionInvalid,
    );
    const { database } = databaseFixture();
    await expect(
      connector.uploadData(database as unknown as Parameters<typeof connector.uploadData>[0]),
    ).rejects.not.toSatisfy(isMobilePowerSyncSessionInvalid);

    expect(onSessionInvalid).not.toHaveBeenCalled();
  });

  it('never notifies when the access token is absent (guest/offline profile)', async () => {
    const onSessionInvalid = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>();
    const connector = new MobilePowerSyncConnector({
      apiBaseUrl: 'https://self.example.com/api/v1',
      getAccessToken: async () => null,
      guardedTables: new Set(['tasks']),
      fetchImpl,
      onSessionInvalid,
    });

    await expect(connector.fetchCredentials()).rejects.toThrow(/No cloud-eligible access token/);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(onSessionInvalid).not.toHaveBeenCalled();
  });

  it('still returns credentials on a successful token fetch without notifying', async () => {
    const onSessionInvalid = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        ok: true,
        data: { token: 'ps-token', endpoint: 'https://ps.example.com', expiresIn: 300 },
      }),
    );
    const connector = createConnector(fetchImpl, { onSessionInvalid });

    const credentials = await connector.fetchCredentials();

    expect(credentials).toMatchObject({ token: 'ps-token', endpoint: 'https://ps.example.com' });
    expect(onSessionInvalid).not.toHaveBeenCalled();
  });

  it('isolates a throwing listener so the session-invalid error still reaches the SDK', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({}, 401));
    const connector = createConnector(fetchImpl, {
      onSessionInvalid: () => {
        throw new Error('listener boom');
      },
    });

    await expect(connector.fetchCredentials()).rejects.toSatisfy(isMobilePowerSyncSessionInvalid);
  });
});

it('drops a late 401 and blocks uploads if the identity changes during token lookup', async () => {
  let owner = 'a';
  const invalid = vi.fn();
  const request = vi.fn(async () => {
    owner = 'b';
    return jsonResponse({}, 401);
  });
  const token = vi.fn(async () => 'token');
  const connector = new MobilePowerSyncConnector({
    apiBaseUrl: 'https://self.example.com/api/v1',
    getAccessToken: token,
    getIdentityId: () => owner,
    guardedTables: new Set(),
    fetchImpl: request,
    onSessionInvalid: invalid,
  });
  await expect(connector.fetchCredentials()).rejects.toThrow('identity changed');
  expect(invalid).not.toHaveBeenCalled();
  owner = 'a';
  token.mockImplementationOnce(async () => {
    owner = 'b';
    return 'token-b';
  });
  const { database, tx } = databaseFixture();
  await expect(connector.uploadData(database as never)).rejects.toThrow('identity changed');
  expect(request).toHaveBeenCalledTimes(1);
  expect(tx.complete).not.toHaveBeenCalled();
});
