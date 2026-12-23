import { describe, expect, it } from 'vitest';
import type {
  MobilePairingSessionStore,
  PairingBinding,
  PairingScope,
  PairingSecretRecord,
} from '@memoflow/app-vue/web-core';
import type { PairingHttpTransport, PairingRpcTicket } from '../pairing-http';
import { serializePairingSecretRecord } from '../pairing-session';
import { MOBILE_T3_READ_SCOPE } from './channel-types';
import {
  createMobileT3SessionAdapter,
  MOBILE_T3_SESSION_ADAPTER_FORBIDDEN_SURFACE,
  MOBILE_T3_SESSION_ADAPTER_SURFACE,
  MobileT3SessionAdapterError,
  resolveMobileT3SessionAvailability,
} from './session-adapter';
import { MOBILE_T3_SECRET_QUERY_PARAMS, createMobileT3Channel } from './channel';
import {
  MOBILE_T3_TICKET_QUERY_PARAM,
  type MobileT3RpcTicket,
  type MobileT3SessionPort,
  type MobileT3SessionValidationResult,
} from './session-port';

const NOW = Date.parse('2026-12-23T00:00:00.000Z');
const SERVER_A = 'https://memoflow-a.example.test';
const SERVER_B = 'https://memoflow-b.example.test';
const DESKTOP_A = 'http://192.168.1.20:4001';
const DESKTOP_B = 'http://192.168.1.21:4001';
const ACCESS_TOKEN = 'access-token-secret-a-4411';
const INVITE_CREDENTIAL = 'pairing-credential-secret-a-9922';
const RPC_TICKET = 'rpc-ticket-secret-7788';

const SCOPE_A: PairingScope = { serverOrigin: SERVER_A, identityId: 'account-1' };
const SCOPE_B: PairingScope = { serverOrigin: SERVER_B, identityId: 'account-2' };

const BINDING_A: PairingBinding = {
  baseUrl: DESKTOP_A,
  environmentId: 'environment-a',
  identityId: 'account-1',
  profileId: 'profile-a',
  grantId: 'grant-a',
  label: 'Desktop A',
};

const SECRETS = [ACCESS_TOKEN, INVITE_CREDENTIAL, 'rpc-ticket-secret', 'wsTicket'];

function sessionRecord(overrides: Partial<PairingSecretRecord & { kind: 'session' }> = {}) {
  return {
    version: 2 as const,
    kind: 'session' as const,
    ...BINDING_A,
    accessToken: ACCESS_TOKEN,
    tokenType: 'Bearer' as const,
    scopes: [MOBILE_T3_READ_SCOPE],
    sessionExpiresAt: '2027-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function inviteRecord(overrides: Partial<PairingSecretRecord & { kind: 'invite' }> = {}) {
  return {
    version: 2 as const,
    kind: 'invite' as const,
    ...BINDING_A,
    credential: INVITE_CREDENTIAL,
    expiresAt: '2027-01-01T00:00:00.000Z',
    ...overrides,
  };
}

interface HarnessOptions {
  readonly scope?: PairingScope | null | (() => PairingScope | null);
  readonly records?: readonly PairingSecretRecord[];
  readonly initiallyEmpty?: boolean;
  readonly ticket?: PairingRpcTicket | Error;
  readonly noTransport?: boolean;
  readonly now?: () => number;
  readonly loadThrows?: Error;
  readonly onTicketCall?: () => void;
}

function createHarness(options: HarnessOptions = {}) {
  const records = new Map<string, PairingSecretRecord>();
  if (!options.initiallyEmpty && options.records) {
    const scope =
      typeof options.scope === 'function' ? options.scope() : (options.scope ?? SCOPE_A);
    if (scope !== null) {
      for (const record of options.records) records.set(JSON.stringify(scope), record);
    }
  }
  const store: MobilePairingSessionStore = {
    async load(scope) {
      if (options.loadThrows) throw options.loadThrows;
      return records.get(JSON.stringify(scope)) ?? null;
    },
    async replace(scope, record) {
      records.set(JSON.stringify(scope), record);
    },
    async clear(scope) {
      records.delete(JSON.stringify(scope));
    },
  };
  const ticketCalls: Array<{ baseUrl: string; accessToken: string }> = [];
  const transportCalls = { describe: 0, exchange: 0, session: 0, issueRpcTicket: 0 };
  const rpcTransport: Pick<PairingHttpTransport, 'issueRpcTicket'> = {
    async issueRpcTicket(baseUrl, accessToken) {
      transportCalls.issueRpcTicket += 1;
      ticketCalls.push({ baseUrl, accessToken });
      options.onTicketCall?.();
      if (options.ticket instanceof Error) throw options.ticket;
      return options.ticket ?? { ticket: RPC_TICKET, expiresAt: '2027-01-01T00:00:00.000Z' };
    },
  };
  const adapter = createMobileT3SessionAdapter({
    scope: options.scope === undefined ? SCOPE_A : options.scope,
    store,
    rpcTransport: options.noTransport ? null : rpcTransport,
    now: options.now ?? (() => NOW),
  });
  return { adapter, records, store, ticketCalls, transportCalls };
}

function setRecord(
  records: Map<string, PairingSecretRecord>,
  scope: PairingScope,
  record: PairingSecretRecord,
) {
  records.set(JSON.stringify(scope), record);
}

async function expectAdapterError(
  promise: Promise<unknown>,
  code: string,
): Promise<MobileT3SessionAdapterError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(MobileT3SessionAdapterError);
    const adapterError = error as MobileT3SessionAdapterError;
    expect(adapterError.code).toBe(code);
    return adapterError;
  }
  throw new Error(`expected MobileT3SessionAdapterError(${code})`);
}

function expectNoSecrets(value: unknown, extraSecrets: readonly string[] = []): void {
  const serialized = JSON.stringify(value) + String(value);
  for (const secret of [...SECRETS, ...extraSecrets]) {
    expect(serialized).not.toContain(secret);
  }
  for (const param of MOBILE_T3_SECRET_QUERY_PARAMS) {
    expect(serialized).not.toContain(param);
  }
}

function expectNoSecretInError(error: unknown, extraSecrets: readonly string[] = []): void {
  expectNoSecrets(
    { message: (error as Error).message, name: (error as Error).name, error },
    extraSecrets,
  );
}

describe('resolveMobileT3SessionAvailability record-state mapping', () => {
  const generation = 3;

  it('maps missing scope (unresolved login) or missing record to unpaired', () => {
    expect(
      resolveMobileT3SessionAvailability({
        scope: null,
        record: sessionRecord(),
        generation,
        now: NOW,
      }),
    ).toEqual({ binding: null, unavailable: 'unpaired' });
    expect(
      resolveMobileT3SessionAvailability({ scope: SCOPE_A, record: null, generation, now: NOW }),
    ).toEqual({ binding: null, unavailable: 'unpaired' });
  });

  it('maps invite and exchange-pending to pending, not a generic failure', () => {
    expect(
      resolveMobileT3SessionAvailability({
        scope: SCOPE_A,
        record: inviteRecord(),
        generation,
        now: NOW,
      }),
    ).toEqual({ binding: null, unavailable: 'pending' });
    expect(
      resolveMobileT3SessionAvailability({
        scope: SCOPE_A,
        record: {
          version: 2,
          kind: 'exchange-pending',
          ...BINDING_A,
          startedAt: '2026-12-22T00:00:00.000Z',
        },
        generation,
        now: NOW,
      }),
    ).toEqual({ binding: null, unavailable: 'pending' });
  });

  it('maps invalid expired to expired and rejected/exchange-unknown to invalid', () => {
    expect(
      resolveMobileT3SessionAvailability({
        scope: SCOPE_A,
        record: { version: 2, kind: 'invalid', ...BINDING_A, reason: 'expired' },
        generation,
        now: NOW,
      }),
    ).toEqual({ binding: null, unavailable: 'expired' });
    for (const reason of ['rejected', 'exchange-unknown'] as const) {
      expect(
        resolveMobileT3SessionAvailability({
          scope: SCOPE_A,
          record: { version: 2, kind: 'invalid', ...BINDING_A, reason },
          generation,
          now: NOW,
        }),
      ).toEqual({ binding: null, unavailable: 'invalid' });
    }
  });

  it('maps a past sessionExpiresAt to expired even if the session record is otherwise valid', () => {
    expect(
      resolveMobileT3SessionAvailability({
        scope: SCOPE_A,
        record: sessionRecord({ sessionExpiresAt: '2026-12-22T23:59:59.000Z' }),
        generation,
        now: NOW,
      }),
    ).toEqual({ binding: null, unavailable: 'expired' });
  });

  it('maps a live session without orchestration:read to scope-missing (exact match, no inheritance)', () => {
    for (const scopes of [[], ['orchestration:operate'], ['orchestration:read:extra']] as const) {
      expect(
        resolveMobileT3SessionAvailability({
          scope: SCOPE_A,
          record: sessionRecord({ scopes: [...scopes] }),
          generation,
          now: NOW,
        }),
      ).toEqual({ binding: null, unavailable: 'scope-missing' });
    }
  });

  it('maps a live session stored under a different account to account-mismatch', () => {
    expect(
      resolveMobileT3SessionAvailability({
        scope: SCOPE_A,
        record: sessionRecord({ identityId: 'account-2' }),
        generation,
        now: NOW,
      }),
    ).toEqual({ binding: null, unavailable: 'account-mismatch' });
  });

  it('yields a binding only for a live session with orchestration:read under the same account', () => {
    const availability = resolveMobileT3SessionAvailability({
      scope: SCOPE_A,
      record: sessionRecord({ scopes: [MOBILE_T3_READ_SCOPE, 'orchestration:operate'] }),
      generation,
      now: NOW,
    });
    expect(availability).toEqual({
      binding: { binding: BINDING_A, generation },
      unavailable: null,
    });
    expect(JSON.stringify(availability)).not.toContain(ACCESS_TOKEN);
    expect(serializePairingSecretRecord(sessionRecord())).toContain(ACCESS_TOKEN);
  });
});

describe('mobile T3 session adapter port behavior', () => {
  it('resolves a ready session to binding + generation without leaking the access token', async () => {
    const { adapter } = createHarness({ records: [sessionRecord()] });
    const availability = await adapter.resolveSession();
    expect(availability).toEqual({
      binding: { binding: BINDING_A, generation: 0 },
      unavailable: null,
    });
    expect(await adapter.getBinding()).toEqual({ binding: BINDING_A, generation: 0 });
    expectNoSecrets(availability);

    const scopes = await adapter.getScopes({
      binding: BINDING_A,
      generation: 0,
    });
    expect(scopes).toEqual([MOBILE_T3_READ_SCOPE]);

    const validation = await adapter.validateSession({
      binding: BINDING_A,
      generation: 0,
      scopes,
    });
    expect(validation).toEqual({ valid: true, hasReadScope: true, hasOperateScope: false });
  });

  it.each([
    ['unpaired', undefined, 'unpaired'],
    ['pending (invite)', inviteRecord(), 'pending'],
    [
      'pending (exchange-pending)',
      {
        version: 2 as const,
        kind: 'exchange-pending' as const,
        ...BINDING_A,
        startedAt: '2026-12-22T00:00:00.000Z',
      },
      'pending',
    ],
    [
      'expired (session expiresAt)',
      sessionRecord({ sessionExpiresAt: '2026-12-22T23:59:59.000Z' }),
      'expired',
    ],
    [
      'expired (invalid marker)',
      { version: 2 as const, kind: 'invalid' as const, ...BINDING_A, reason: 'expired' as const },
      'expired',
    ],
    [
      'invalid (rejected)',
      { version: 2 as const, kind: 'invalid' as const, ...BINDING_A, reason: 'rejected' as const },
      'invalid',
    ],
    [
      'invalid (exchange-unknown)',
      {
        version: 2 as const,
        kind: 'invalid' as const,
        ...BINDING_A,
        reason: 'exchange-unknown' as const,
      },
      'invalid',
    ],
    ['scope-missing', sessionRecord({ scopes: ['orchestration:operate'] }), 'scope-missing'],
    ['account-mismatch', sessionRecord({ identityId: 'account-2' }), 'account-mismatch'],
  ])(
    'maps %s to an explicit unavailable reason and never yields a binding',
    async (_label, record, reason) => {
      const { adapter } = createHarness({ records: record ? [record] : [] });
      const availability = await adapter.resolveSession();
      expect(availability).toEqual({ binding: null, unavailable: reason });
      expect(await adapter.getBinding()).toBeNull();
      expectNoSecrets(availability);
    },
  );

  it('reports unpaired when the account scope is unresolved (null) or invalid', async () => {
    const unresolved = createHarness({ scope: null, records: [sessionRecord()] });
    expect(await unresolved.adapter.resolveSession()).toEqual({
      binding: null,
      unavailable: 'unpaired',
    });
    expect(await unresolved.adapter.getBinding()).toBeNull();

    const placeholder = createHarness({
      scope: { serverOrigin: SERVER_A, identityId: 'default' },
      records: [sessionRecord()],
    });
    expect(await placeholder.adapter.resolveSession()).toEqual({
      binding: null,
      unavailable: 'unpaired',
    });
  });

  it('reports unpaired when the storage load fails without exposing the storage error', async () => {
    const loadError = new Error(
      `storage failed for ${ACCESS_TOKEN} https://memoflow-a.example.test?wsTicket=${RPC_TICKET}`,
    );
    const { adapter } = createHarness({ records: [sessionRecord()], loadThrows: loadError });
    expect(await adapter.resolveSession()).toEqual({ binding: null, unavailable: 'unpaired' });
    const error = await expectAdapterError(
      adapter.requestRpcTicket({ binding: BINDING_A, generation: 0, use: 'rpc' }),
      'unpaired',
    );
    expectNoSecretInError(error, ['storage failed']);
  });

  it('maps unavailable reasons to matching fixed errors from throwing methods', async () => {
    const cases: Array<[PairingSecretRecord | null, string]> = [
      [null, 'unpaired'],
      [inviteRecord(), 'exchange-pending'],
      [sessionRecord({ sessionExpiresAt: '2026-12-22T23:00:00.000Z' }), 'expired'],
      [{ version: 2, kind: 'invalid', ...BINDING_A, reason: 'rejected' }, 'invalid'],
      [sessionRecord({ scopes: ['orchestration:operate'] }), 'scope-missing'],
      [sessionRecord({ identityId: 'account-2' }), 'account-mismatch'],
    ];
    for (const [record, code] of cases) {
      const { adapter } = createHarness({ records: record ? [record] : [] });
      const binding = await adapter.getBinding();
      expect(binding).toBeNull();
      const ticketError = await expectAdapterError(
        adapter.requestRpcTicket({ binding: BINDING_A, generation: 0, use: 'rpc' }),
        code,
      );
      expect(ticketError.message).toBe(new MobileT3SessionAdapterError(code as never).message);
      expectNoSecretInError(ticketError);
      await expectAdapterError(adapter.getRpcSocketUrl({ binding: BINDING_A }), code);
    }
  });
});

describe('mobile T3 session adapter read-scope validation', () => {
  it('denies when the stored record lacks orchestration:read and flags scope-missing', async () => {
    const { adapter } = createHarness({
      records: [sessionRecord({ scopes: ['orchestration:operate'] })],
    });
    const validation = await adapter.validateSession({
      binding: BINDING_A,
      generation: 0,
      scopes: ['orchestration:operate'],
    });
    expect(validation).toEqual({ valid: false, hasReadScope: false, reason: 'scope-missing' });
    const error = await expectAdapterError(
      adapter.requestRpcTicket({ binding: BINDING_A, generation: 0, use: 'rpc' }),
      'scope-missing',
    );
    expect(error.message).toContain('orchestration:read');
  });

  it('denies by default when the caller scope list is empty, even if the stored record has the scope', async () => {
    const { adapter } = createHarness({ records: [sessionRecord()] });
    const validation: MobileT3SessionValidationResult = await adapter.validateSession({
      binding: BINDING_A,
      generation: 0,
      scopes: [],
    });
    expect(validation).toEqual({ valid: false, hasReadScope: false, reason: 'scope-missing' });
  });

  it('maps non-scope unavailable states to validation reasons', async () => {
    const cases: Array<[PairingSecretRecord | null, MobileT3SessionValidationResult['reason']]> = [
      [null, 'missing-session'],
      [inviteRecord(), 'missing-session'],
      [sessionRecord({ sessionExpiresAt: '2026-12-22T23:00:00.000Z' }), 'expired'],
      [{ version: 2, kind: 'invalid', ...BINDING_A, reason: 'rejected' }, 'revoked'],
      [sessionRecord({ identityId: 'account-2' }), 'missing-session'],
    ];
    for (const [record, reason] of cases) {
      const { adapter } = createHarness({ records: record ? [record] : [] });
      const validation = await adapter.validateSession({
        binding: BINDING_A,
        generation: 0,
        scopes: [MOBILE_T3_READ_SCOPE],
      });
      expect(validation).toEqual({ valid: false, hasReadScope: false, reason });
    }
  });
});

describe('mobile T3 session adapter generation and stale-ticket isolation', () => {
  it('bumps generation when the account/session identity changes and rejects the old generation ticket', async () => {
    const { adapter, records } = createHarness({ records: [sessionRecord()] });
    const first = await adapter.getBinding();
    expect(first).toEqual({ binding: BINDING_A, generation: 0 });

    // Account switch: new MemoFlow server + identity, new session record.
    const scopeRef = { current: SCOPE_A };
    const scoped = createHarness({
      scope: () => scopeRef.current,
      records: [sessionRecord()],
    });
    const initial = await scoped.adapter.getBinding();
    expect(initial?.generation).toBe(0);
    await scoped.adapter.requestRpcTicket({ binding: BINDING_A, generation: 0, use: 'rpc' });
    expect(scoped.ticketCalls).toHaveLength(1);

    scopeRef.current = SCOPE_B;
    setRecord(scoped.records, SCOPE_B, {
      ...sessionRecord(),
      baseUrl: DESKTOP_B,
      environmentId: 'environment-b',
      identityId: 'account-2',
      profileId: 'profile-b',
      grantId: 'grant-b',
      sessionId: 'session-b',
    });
    const next = await scoped.adapter.getBinding();
    expect(next?.generation).toBe(1);
    expect(next?.binding).toMatchObject({
      baseUrl: DESKTOP_B,
      environmentId: 'environment-b',
      identityId: 'account-2',
      grantId: 'grant-b',
    });

    // Old generation ticket request is rejected before touching the transport.
    const callsBeforeStale = scoped.ticketCalls.length;
    await expectAdapterError(
      scoped.adapter.requestRpcTicket({ binding: BINDING_A, generation: 0, use: 'rpc' }),
      'stale-generation',
    );
    expect(scoped.ticketCalls).toHaveLength(callsBeforeStale);
    await expectAdapterError(
      scoped.adapter.getScopes({ binding: BINDING_A, generation: 0 }),
      'stale-generation',
    );
    const staleValidation = await scoped.adapter.validateSession({
      binding: BINDING_A,
      generation: 0,
      scopes: [MOBILE_T3_READ_SCOPE],
    });
    expect(staleValidation.valid).toBe(false);

    // The new generation mints its own ticket.
    const fresh = await scoped.adapter.requestRpcTicket({
      binding: next!.binding,
      generation: 1,
      use: 'rpc',
    });
    expect(fresh.ticket).toBe(RPC_TICKET);
    expect(scoped.ticketCalls).toHaveLength(callsBeforeStale + 1);
    void adapter;
    void records;
  });

  it('bumps generation when the stored sessionId changes within the same account (re-pair)', async () => {
    const { adapter, records } = createHarness({
      records: [sessionRecord({ sessionId: 'session-1' })],
    });
    expect((await adapter.getBinding())?.generation).toBe(0);
    setRecord(records, SCOPE_A, sessionRecord({ sessionId: 'session-2' }));
    expect((await adapter.getBinding())?.generation).toBe(1);
    await expectAdapterError(
      adapter.requestRpcTicket({ binding: BINDING_A, generation: 0, use: 'rpc' }),
      'stale-generation',
    );
  });

  it('keeps the generation stable across repeated reads of the same session', async () => {
    const { adapter } = createHarness({ records: [sessionRecord({ sessionId: 'session-1' })] });
    expect((await adapter.getBinding())?.generation).toBe(0);
    expect((await adapter.getBinding())?.generation).toBe(0);
    expect(await adapter.resolveSession()).toMatchObject({
      binding: { generation: 0 },
    });
  });

  it('invalidates the ticket when the identity changes mid-flight', async () => {
    const scopeRef = { current: SCOPE_A };
    const scoped = createHarness({
      scope: () => scopeRef.current,
      records: [sessionRecord()],
      onTicketCall: () => {
        scopeRef.current = SCOPE_B;
        setRecord(scoped.records, SCOPE_B, {
          ...sessionRecord(),
          identityId: 'account-2',
          environmentId: 'environment-b',
          grantId: 'grant-b',
          sessionId: 'session-b',
        });
      },
    });
    const binding = await scoped.adapter.getBinding();
    expect(binding?.generation).toBe(0);
    // The transport returns a ticket for generation 0 but the identity changed
    // while in flight: the stale response must not be reused.
    const error = await expectAdapterError(
      scoped.adapter.requestRpcTicket({ binding: binding!.binding, generation: 0, use: 'rpc' }),
      'stale-generation',
    );
    expectNoSecretInError(error, [RPC_TICKET]);
  });

  it('admits the next generation only after re-validating and rejects the superseded one', async () => {
    const { adapter, ticketCalls } = createHarness({ records: [sessionRecord()] });
    const binding = await adapter.getBinding();
    expect(binding?.generation).toBe(0);
    // A new connection carrying the next ordinal is adopted once its record
    // re-validates (C-a-2 passes its own connection ordinal to the port).
    expect(await adapter.getScopes({ binding: binding!.binding, generation: 1 })).toEqual([
      MOBILE_T3_READ_SCOPE,
    ]);
    expect((await adapter.getBinding())?.generation).toBe(1);
    // The superseded generation can no longer mint a ticket.
    await expectAdapterError(
      adapter.requestRpcTicket({ binding: binding!.binding, generation: 0, use: 'rpc' }),
      'stale-generation',
    );
    expect(ticketCalls).toHaveLength(0);
    // A far-future generation is never accepted.
    await expectAdapterError(
      adapter.requestRpcTicket({ binding: binding!.binding, generation: 5, use: 'rpc' }),
      'stale-generation',
    );
    expect(ticketCalls).toHaveLength(0);
  });

  it('honours the channel ordinal across a reconnect without bumping the identity generation', async () => {
    const { adapter } = createHarness({ records: [sessionRecord()] });
    const first = await adapter.getBinding();
    expect(first?.generation).toBe(0);
    const second = await adapter.getBinding();
    expect(second?.generation).toBe(0);
    // A new connection from the channel: ordinal 1 on top of generation 0.
    // The ahead ordinal is adopted once its record re-validates; the next
    // binding moves to generation 1 and the superseded generation is denied.
    const scopes = await adapter.getScopes({ binding: second!.binding, generation: 1 });
    expect(scopes).toEqual([MOBILE_T3_READ_SCOPE]);
    const third = await adapter.getBinding();
    expect(third?.generation).toBe(1);
    // Binding + ordinal from the same connection (1) validates; the superseded
    // generation (0) and a future connection (2) are denied.
    const currentValidation = await adapter.validateSession({
      binding: third!.binding,
      generation: 1,
      scopes,
    });
    expect(currentValidation).toEqual({
      valid: true,
      hasReadScope: true,
      hasOperateScope: false,
    });
    const staleValidation = await adapter.validateSession({
      binding: third!.binding,
      generation: 0,
      scopes,
    });
    expect(staleValidation).toEqual({
      valid: false,
      hasReadScope: false,
      reason: 'missing-session',
    });
    const tooFarValidation = await adapter.validateSession({
      binding: third!.binding,
      generation: 2,
      scopes,
    });
    expect(tooFarValidation).toEqual({
      valid: false,
      hasReadScope: false,
      reason: 'missing-session',
    });
  });

  it('rejects a binding that does not match the current session before touching the transport', async () => {
    const { adapter } = createHarness({ records: [sessionRecord()] });
    await expectAdapterError(
      adapter.requestRpcTicket({
        binding: { ...BINDING_A, grantId: 'grant-other' },
        generation: 0,
        use: 'rpc',
      }),
      'unavailable',
    );
    const h = createHarness({ records: [sessionRecord()] });
    await expectAdapterError(
      h.adapter.requestRpcTicket({
        binding: { ...BINDING_A, environmentId: 'environment-other' },
        generation: 0,
        use: 'rpc',
      }),
      'unavailable',
    );
    await expectAdapterError(
      h.adapter.requestRpcTicket({
        binding: { ...BINDING_A, baseUrl: DESKTOP_B },
        generation: 0,
        use: 'rpc',
      }),
      'unavailable',
    );
    expect(h.ticketCalls).toHaveLength(0);
    await expectAdapterError(
      h.adapter.getRpcSocketUrl({ binding: { ...BINDING_A, grantId: 'x' } }),
      'unavailable',
    );
    expect(h.ticketCalls).toHaveLength(0);
  });
});

describe('mobile T3 session adapter secrets and errors', () => {
  it('never carries ticket, access token, credential or URL query in errors', async () => {
    const ticketError = new Error(
      `ticket failed ${DESKTOP_A}?wsTicket=${RPC_TICKET}&orchestrationProtocol=2 ${ACCESS_TOKEN}`,
    );
    const { adapter, ticketCalls } = createHarness({
      records: [sessionRecord()],
      ticket: ticketError,
    });
    const error = await expectAdapterError(
      adapter.requestRpcTicket({ binding: BINDING_A, generation: 0, use: 'rpc' }),
      'unavailable',
    );
    expect(ticketCalls).toHaveLength(1);
    expect(ticketCalls[0]).toEqual({ baseUrl: DESKTOP_A, accessToken: ACCESS_TOKEN });
    expectNoSecretInError(error, ['wsTicket', 'orchestrationProtocol', DESKTOP_A]);
    expect(error.message).toBe(new MobileT3SessionAdapterError('unavailable').message);

    // A successful mint returns only the ticket/expiry, and the ticket is not
    // embedded anywhere else in the adapter state.
    const ok = await createHarness({
      records: [sessionRecord()],
    }).adapter.requestRpcTicket({ binding: BINDING_A, generation: 0, use: 'rpc' });
    expect(Object.keys(ok).sort()).toEqual(['expiresAt', 'ticket']);
    expect(ok.ticket).toBe(RPC_TICKET);
  });

  it('returns the base socket URL without credentials or query string', async () => {
    const { adapter } = createHarness({ records: [sessionRecord()] });
    const url = await adapter.getRpcSocketUrl({ binding: BINDING_A });
    expect(url).toBe('ws://192.168.1.20:4001/ws');
    expect(url).not.toContain('?');
    expect(url).not.toContain(ACCESS_TOKEN);
    expect(url).not.toContain('wsTicket');
    expect(url).not.toContain('orchestrationProtocol');
  });

  it('refuses non-rpc ticket use and a missing transport without secrets', async () => {
    const { adapter, ticketCalls } = createHarness({ records: [sessionRecord()] });
    const nonRpc = await expectAdapterError(
      adapter.requestRpcTicket({ binding: BINDING_A, generation: 0, use: 'media' as never }),
      'unavailable',
    );
    expectNoSecretInError(nonRpc);
    expect(ticketCalls).toHaveLength(0);

    const noTransport = createHarness({ records: [sessionRecord()], noTransport: true });
    const error = await expectAdapterError(
      noTransport.adapter.requestRpcTicket({ binding: BINDING_A, generation: 0, use: 'rpc' }),
      'unavailable',
    );
    expectNoSecretInError(error);
  });

  it('asks only the existing issueRpcTicket transport method (never exchange/describe/session)', async () => {
    const { adapter, transportCalls } = createHarness({ records: [sessionRecord()] });
    await adapter.requestRpcTicket({ binding: BINDING_A, generation: 0, use: 'rpc' });
    expect(transportCalls).toEqual({
      describe: 0,
      exchange: 0,
      session: 0,
      issueRpcTicket: 1,
    });
  });
});

describe('mobile T3 session adapter port surface (writes owned by channel/commands)', () => {
  it('exposes only the MobileT3SessionPort methods plus resolveSession', () => {
    const { adapter } = createHarness({ records: [sessionRecord()] });
    expect(Object.keys(adapter).sort()).toEqual([...MOBILE_T3_SESSION_ADAPTER_SURFACE].sort());
    const surface = adapter as unknown as Record<string, unknown>;
    for (const forbidden of MOBILE_T3_SESSION_ADAPTER_FORBIDDEN_SURFACE) {
      expect(surface[forbidden]).toBeUndefined();
      expect(forbidden in adapter).toBe(false);
    }
    expect(Object.keys(MOBILE_T3_SESSION_ADAPTER_SURFACE).sort()).not.toContain('dispatchCommand');
  });

  it('keeps writes out of the adapter: commands live in channel.ts/commands.ts, not here', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const source = await fs.readFile(
      path.resolve(import.meta.dirname, './session-adapter.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/dispatchCommand\s*\(/u);
    expect(source).not.toMatch(/orchestration\.dispatchCommand['"`]?\s*[()]/u);
    expect(source).not.toMatch(/\b(?:sendMessage|approve|approval|reject|deny|submit)\s*[(:]/u);
  });

  it('drives the channel subscribe session with the real adapter (no write until called)', async () => {
    const { adapter } = createHarness({ records: [sessionRecord()] });
    const subscriptionCalls: string[] = [];
    const connectCalls: string[] = [];
    const socketUrlSeen: string[] = [];
    const shellQueue: unknown[] = [];
    const wakeShell: { fn: (() => void) | null } = { fn: null };
    const shellIterable: AsyncIterable<unknown> = {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<unknown>> {
            for (;;) {
              if (shellQueue.length > 0) return { value: shellQueue.shift(), done: false };
              await new Promise<void>((resolve) => {
                wakeShell.fn = resolve;
              });
            }
          },
        };
      },
    };
    const channel = createMobileT3Channel({
      sessionPort: adapter,
      sessionFactory: {
        async connect(input) {
          connectCalls.push(input.socketUrl);
          socketUrlSeen.push(input.socketUrl);
          return {
            ready: Promise.resolve(undefined),
            initialConfig: Promise.resolve({ environment: { environmentId: 'environment-a' } }),
            client: {
              'orchestration.subscribeShell': (input2) => {
                subscriptionCalls.push(`subscribeShell:${JSON.stringify(input2)}`);
                return shellIterable;
              },
              'orchestration.subscribeThread': (input2) => {
                subscriptionCalls.push(`subscribeThread:${JSON.stringify(input2)}`);
                return shellIterable;
              },
            },
          };
        },
      },
      createWebSocketConstructor: () => class {} as never,
    });
    const started = channel.start();
    // The channel awaits session.ready/initialConfig before subscribing shell.
    await new Promise((resolve) => setTimeout(resolve, 0));
    shellQueue.push({ kind: 'snapshot', snapshot: { snapshotSequence: 1, threads: [] } });
    wakeShell.fn?.();
    await started;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(channel.getSnapshot().state).toBe('online');
    expect(channel.getSnapshot().environmentId).toBe('environment-a');
    expect(channel.getSnapshot().generation).toBe(1);
    expect(connectCalls).toHaveLength(1);
    const url = new URL(socketUrlSeen[0]!);
    expect(url.searchParams.get(MOBILE_T3_TICKET_QUERY_PARAM)).toBe(RPC_TICKET);
    expect(subscriptionCalls).toEqual(['subscribeShell:{}']);
    expect(subscriptionCalls.join(' ')).not.toContain('dispatchCommand');
    await channel.stop();
    // The adapter port itself still exposes no write/dispatch method; the
    // channel owns the whitelisted commands.
    for (const forbidden of MOBILE_T3_SESSION_ADAPTER_FORBIDDEN_SURFACE) {
      expect((adapter as unknown as Record<string, unknown>)[forbidden]).toBeUndefined();
    }
  });

  it('reports scope-missing to the adapter caller and denies the C-a-2 channel when orchestration:read is absent', async () => {
    const { adapter } = createHarness({
      records: [sessionRecord({ scopes: ['orchestration:operate'] })],
    });
    const channel = createMobileT3Channel({
      sessionPort: adapter,
      sessionFactory: {
        async connect() {
          throw new Error('must not connect');
        },
      },
      createWebSocketConstructor: () => class {} as never,
    });
    await channel.start();
    expect(channel.getSnapshot().state).toBe('error');
    // C-a-2 maps a null binding to `session-unavailable` before validation
    // runs, and has no specific scope reason for a null binding; the adapter
    // itself still reports `scope-missing` explicitly to its callers.
    expect(channel.getSnapshot().error?.code).toBe('session-unavailable');
    expect((await adapter.resolveSession()).unavailable).toBe('scope-missing');
    const validation = await adapter.validateSession({
      binding: { ...BINDING_A },
      generation: 0,
      scopes: [MOBILE_T3_READ_SCOPE],
    });
    expect(validation.reason).toBe('scope-missing');
    const serialized = JSON.stringify(channel.getSnapshot());
    for (const secret of [...SECRETS, ...MOBILE_T3_SECRET_QUERY_PARAMS]) {
      expect(serialized).not.toContain(secret);
    }
    await channel.stop();
  });

  it('reports hasOperateScope only when the stored token grant and live scopes both list operate', async () => {
    const legacy = createHarness({ records: [sessionRecord()] }).adapter;
    expect(
      await legacy.validateSession({
        binding: BINDING_A,
        generation: 0,
        scopes: [MOBILE_T3_READ_SCOPE, 'orchestration:operate'],
      }),
    ).toEqual({ valid: true, hasReadScope: true, hasOperateScope: false });
    expect(await legacy.requireOperateSession({ binding: BINDING_A, generation: 0 })).toMatchObject(
      { valid: true, hasReadScope: true, hasOperateScope: false },
    );

    const dual = createHarness({
      records: [sessionRecord({ scopes: [MOBILE_T3_READ_SCOPE, 'orchestration:operate'] })],
    }).adapter;
    expect(
      await dual.validateSession({
        binding: BINDING_A,
        generation: 0,
        scopes: [MOBILE_T3_READ_SCOPE, 'orchestration:operate'],
      }),
    ).toEqual({ valid: true, hasReadScope: true, hasOperateScope: true });
    expect(
      await dual.validateSession({
        binding: BINDING_A,
        generation: 0,
        scopes: [MOBILE_T3_READ_SCOPE],
      }),
    ).toEqual({ valid: true, hasReadScope: true, hasOperateScope: false });
    expect(await dual.requireOperateSession({ binding: BINDING_A, generation: 0 })).toMatchObject({
      valid: true,
      hasReadScope: true,
      hasOperateScope: true,
    });
  });

  it('rejects old tickets and socket URLs after invalidate bumps the generation', async () => {
    const { adapter, ticketCalls } = createHarness({
      records: [sessionRecord({ scopes: [MOBILE_T3_READ_SCOPE, 'orchestration:operate'] })],
    });
    const first = await adapter.getBinding();
    expect(first?.generation).toBe(0);
    adapter.invalidate();
    const after = await adapter.getBinding();
    expect(after?.generation).toBe(1);
    await expectAdapterError(
      adapter.requestRpcTicket({ binding: BINDING_A, generation: 0, use: 'rpc' }),
      'stale-generation',
    );
    expect(ticketCalls).toHaveLength(0);
    expect(
      await adapter.requireOperateSession({ binding: BINDING_A, generation: 0 }),
    ).toMatchObject({ valid: false, hasOperateScope: false, reason: 'missing-session' });
    expect(
      await adapter.requireOperateSession({ binding: BINDING_A, generation: 1 }),
    ).toMatchObject({ valid: true, hasOperateScope: true });
  });

  it('keeps the MobileT3SessionPort contract shape available as a type', () => {
    const { adapter } = createHarness({ records: [sessionRecord()] });
    const port: MobileT3SessionPort = adapter;
    expect(typeof port.getBinding).toBe('function');
    expect(typeof port.getScopes).toBe('function');
    expect(typeof port.validateSession).toBe('function');
    expect(typeof port.requestRpcTicket).toBe('function');
    expect(typeof port.getRpcSocketUrl).toBe('function');
    void (null as unknown as MobileT3RpcTicket);
  });
});

describe('mobile T3 session adapter + channel write authorization (C-a-3b)', () => {
  it('allows a dual-scope live session to send and approval only through the channel whitelist', async () => {
    const { adapter } = createHarness({
      records: [sessionRecord({ scopes: [MOBILE_T3_READ_SCOPE, 'orchestration:operate'] })],
    });
    const dispatchCalls: Array<Record<string, unknown>> = [];
    const shellQueue: unknown[] = [];
    let wake: (() => void) | null = null;
    const iterable: AsyncIterable<unknown> = {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<unknown>> {
            for (;;) {
              if (shellQueue.length > 0) return { value: shellQueue.shift(), done: false };
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            }
          },
        };
      },
    };
    const channel = createMobileT3Channel({
      sessionPort: adapter,
      sessionFactory: {
        async connect() {
          return {
            ready: Promise.resolve(undefined),
            initialConfig: Promise.resolve({ environment: { environmentId: 'environment-a' } }),
            client: {
              'orchestration.subscribeShell': () => iterable,
              'orchestration.subscribeThread': () => iterable,
              'orchestration.dispatchCommand': async (command) => {
                dispatchCalls.push(command as Record<string, unknown>);
                return { sequence: 1 };
              },
            },
          };
        },
      },
      createWebSocketConstructor: () => class {} as never,
    });
    const started = channel.start();
    await new Promise((resolve) => setTimeout(resolve, 0));
    shellQueue.push({ kind: 'snapshot', snapshot: { snapshotSequence: 1, threads: [] } });
    wake?.();
    await started;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(channel.getSnapshot().state).toBe('online');

    const sent = await channel.sendMessage('thread-1', 'hello');
    expect(sent.ok).toBe(true);
    expect(dispatchCalls).toHaveLength(1);
    expect(dispatchCalls[0]).toMatchObject({
      type: 'message.dispatch',
      text: 'hello',
      attachments: [],
    });
    await channel.stop();
  });

  it('denies writes on a legacy read-only record while keeping read access', async () => {
    const { adapter } = createHarness({ records: [sessionRecord()] });
    const sendResult = await (async () => {
      const dispatchCalls: Array<Record<string, unknown>> = [];
      const shellQueue: unknown[] = [];
      let wake: (() => void) | null = null;
      const iterable: AsyncIterable<unknown> = {
        [Symbol.asyncIterator]() {
          return {
            async next(): Promise<IteratorResult<unknown>> {
              for (;;) {
                if (shellQueue.length > 0) return { value: shellQueue.shift(), done: false };
                await new Promise<void>((resolve) => {
                  wake = resolve;
                });
              }
            },
          };
        },
      };
      const channel = createMobileT3Channel({
        sessionPort: adapter,
        sessionFactory: {
          async connect() {
            return {
              ready: Promise.resolve(undefined),
              initialConfig: Promise.resolve({ environment: { environmentId: 'environment-a' } }),
              client: {
                'orchestration.subscribeShell': () => iterable,
                'orchestration.subscribeThread': () => iterable,
                'orchestration.dispatchCommand': async (command) => {
                  dispatchCalls.push(command as Record<string, unknown>);
                  return { sequence: 1 };
                },
              },
            };
          },
        },
        createWebSocketConstructor: () => class {} as never,
      });
      const started = channel.start();
      await new Promise((resolve) => setTimeout(resolve, 0));
      shellQueue.push({ kind: 'snapshot', snapshot: { snapshotSequence: 1, threads: [] } });
      wake?.();
      await started;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(channel.getSnapshot().state).toBe('online');
      const result = await channel.sendMessage('thread-1', 'hello');
      expect(dispatchCalls).toHaveLength(0);
      await channel.stop();
      return result;
    })();
    expect(sendResult).toMatchObject({ ok: false, error: { code: 'permission-insufficient' } });
    for (const secret of SECRETS) {
      expect(JSON.stringify(sendResult)).not.toContain(secret);
    }
  });
});
