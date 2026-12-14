import { createExternalAgentScopePolicy } from '@memoflow/agent-gateway';
import { describe, expect, it, vi } from 'vitest';
import { PAT_LAST_USED_WRITE_INTERVAL_MS, createScopedPatService } from './scoped-pat';

describe('External scoped PAT boundary', () => {
  it.each([
    { flags: {}, scope: 'tasks:write' },
    { flags: { writeEnabled: true }, scope: 'routines:write' },
  ] as const)('refuses disabled $scope before any storage action', async ({ flags, scope }) => {
    const transaction = vi.fn();
    const service = createScopedPatService({
      scopePolicy: createExternalAgentScopePolicy(flags),
      database: { $transaction: transaction } as never,
      audience: 'https://api.memo.test/mcp',
      accountIsActive: async () => true,
    });
    await expect(
      service.create('identity-a', { name: 'policy fixture', scopes: ['goals:read', scope] }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(transaction).not.toHaveBeenCalled();
  });

  it('lists only live PATs without a page cap so old valid tokens stay revocable (audit 11)', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const service = createScopedPatService({
      database: {
        $transaction: async (run: (tx: unknown) => unknown) =>
          run({
            $executeRaw: vi.fn(),
            cloudAuthUser: { findUnique: vi.fn().mockResolvedValue({ disabledAt: null }) },
          }),
        externalAgentPat: { findMany },
      } as never,
      audience: 'https://api.memo.test/mcp',
      accountIsActive: async () => true,
    });
    await service.list('identity-a');
    const query = findMany.mock.calls[0][0];
    expect(query.where).toMatchObject({ userId: 'identity-a', revokedAt: null });
    expect(query.where.expiresAt.gt).toBeInstanceOf(Date);
    expect(query).not.toHaveProperty('take');
  });
  it('uses the injected Account owner authority without touching its table', async () => {
    const accountIsActive = vi.fn().mockResolvedValue(false);
    const service = createScopedPatService({
      database: {
        $transaction: async (run: (tx: unknown) => unknown) =>
          run({
            $executeRaw: vi.fn(),
            cloudAuthUser: { findUnique: vi.fn().mockResolvedValue({ disabledAt: null }) },
          }),
      } as never,
      audience: 'https://api.memo.test/mcp',
      accountIsActive,
    });
    await expect(service.create('identity-a', { name: 'pilot' })).rejects.toThrow(
      'Inactive account',
    );
    expect(accountIsActive).toHaveBeenCalledWith('identity-a', undefined);
  });
  it('rejects session-shaped and duplicate bearer credentials before reading storage', async () => {
    const findUnique = vi.fn();
    const service = createScopedPatService({
      database: {
        $transaction: async (run: (tx: unknown) => unknown) =>
          run({ $executeRaw: vi.fn(), externalAgentPat: { findUnique } }),
      } as never,
      audience: 'https://api.memo.test/mcp',
      accountIsActive: async () => true,
    });
    expect(await service.authenticate('Bearer session-token')).toBeNull();
    expect(await service.authenticate('Bearer mfp_invalid, Bearer mfp_invalid')).toBeNull();
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('signs the granted lifetime, defaulting to 90 days and capping at 365', async () => {
    const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      ...data,
      revokedAt: null,
    }));
    const service = createScopedPatService({
      database: {
        $transaction: async (run: (tx: unknown) => unknown) =>
          run({
            $executeRaw: vi.fn(),
            cloudAuthUser: { findUnique: vi.fn().mockResolvedValue({ disabledAt: null }) },
          }),
        externalAgentPat: { create },
      } as never,
      audience: 'https://api.memo.test/mcp',
      accountIsActive: async () => true,
    });
    const daysBetween = (expiresAt: Date, started: number) =>
      Math.round((expiresAt.getTime() - started) / 86400000);

    const defaultedAt = Date.now();
    await service.create('identity-a', { name: 'default' });
    await service.create('identity-a', { name: 'yearly', expiresInDays: 365 });
    expect(daysBetween(create.mock.calls[0][0].data.expiresAt as Date, defaultedAt)).toBe(90);
    expect(daysBetween(create.mock.calls[1][0].data.expiresAt as Date, defaultedAt)).toBe(365);

    await expect(
      service.create('identity-a', { name: 'too long', expiresInDays: 366 }),
    ).rejects.toThrow();
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('preserves independently granted reads when writes are disabled', async () => {
    const findUnique = vi.fn().mockResolvedValue({
      id: 'pat-domain',
      userId: 'identity-a',
      audience: 'https://api.memo.test/mcp',
      accountIsActive: async () => true,
      expiresAt: new Date(Date.now() + 60000),
      revokedAt: null,
      scopes: ['notifications:read', 'schedules:read', 'schedules:write'],
    });
    const service = createScopedPatService({
      database: {
        $transaction: async (run: (tx: unknown) => unknown) =>
          run({
            $executeRaw: vi.fn(),
            externalAgentPat: { findUnique },
            cloudAuthUser: { findUnique: vi.fn().mockResolvedValue({ disabledAt: null }) },
          }),
      } as never,
      audience: 'https://api.memo.test/mcp',
      accountIsActive: async () => true,
    });
    expect(await service.authenticate(`Bearer mfp_${'c'.repeat(43)}`)).toEqual({
      identityId: 'identity-a',
      credentialId: 'pat-domain',
      credentialType: 'pat',
      scopes: ['notifications:read', 'schedules:read'],
    });
  });

  it('rejects a revoked grant even when a credential digest matches', async () => {
    const findUnique = vi.fn().mockResolvedValue({
      id: 'pat-id',
      userId: 'identity-a',
      audience: 'https://api.memo.test/mcp',
      accountIsActive: async () => true,
      expiresAt: new Date(Date.now() + 60000),
      revokedAt: new Date(),
      scopes: ['goals:read'],
    });
    const service = createScopedPatService({
      database: {
        $transaction: async (run: (tx: unknown) => unknown) =>
          run({ $executeRaw: vi.fn(), externalAgentPat: { findUnique } }),
      } as never,
      audience: 'https://api.memo.test/mcp',
      accountIsActive: async () => true,
    });
    expect(await service.authenticate(`Bearer mfp_${'a'.repeat(43)}`)).toBeNull();
  });

  it('authenticates a PAT containing relations:read scope', async () => {
    const findUnique = vi.fn().mockResolvedValue({
      id: 'pat-rel',
      userId: 'identity-a',
      audience: 'https://api.memo.test/mcp',
      accountIsActive: async () => true,
      expiresAt: new Date(Date.now() + 60000),
      revokedAt: null,
      scopes: ['relations:read'],
    });
    const service = createScopedPatService({
      database: {
        $transaction: async (run: (tx: unknown) => unknown) =>
          run({
            $executeRaw: vi.fn(),
            externalAgentPat: { findUnique },
            cloudAuthUser: { findUnique: vi.fn().mockResolvedValue({ disabledAt: null }) },
          }),
      } as never,
      audience: 'https://api.memo.test/mcp',
      accountIsActive: async () => true,
    });
    const principal = await service.authenticate(`Bearer mfp_${'b'.repeat(43)}`);
    expect(principal).toEqual({
      identityId: 'identity-a',
      credentialId: 'pat-rel',
      credentialType: 'pat',
      scopes: ['relations:read'],
    });
  });
});

describe('External scoped PAT last-used writeback', () => {
  /** Real service over a fake client, so the throttle decision is exercised, not mocked. */
  async function authenticateWith(lastUsedAt: Date | null, write: () => Promise<unknown>) {
    const updateMany = vi.fn(write);
    const service = createScopedPatService({
      database: {
        $transaction: async (run: (tx: unknown) => unknown) =>
          run({
            $executeRaw: vi.fn(),
            externalAgentPat: {
              findUnique: vi.fn().mockResolvedValue({
                id: 'pat-usage',
                userId: 'identity-a',
                audience: 'https://api.memo.test/mcp',
                expiresAt: new Date(Date.now() + 60_000),
                revokedAt: null,
                lastUsedAt,
                scopes: ['goals:read'],
              }),
            },
            cloudAuthUser: { findUnique: vi.fn().mockResolvedValue({ disabledAt: null }) },
          }),
        externalAgentPat: { updateMany },
      } as never,
      audience: 'https://api.memo.test/mcp',
      accountIsActive: async () => true,
    });
    const principal = await service.authenticate(`Bearer mfp_${'d'.repeat(43)}`);
    return { principal, updateMany };
  }

  it('records the first successful use after the credential checks pass', async () => {
    const { principal, updateMany } = await authenticateWith(null, async () => ({ count: 1 }));
    expect(principal).toMatchObject({ credentialId: 'pat-usage', identityId: 'identity-a' });
    expect(updateMany).toHaveBeenCalledTimes(1);
    const [args] = updateMany.mock.calls[0] as [{ where: unknown; data: { lastUsedAt: Date } }];
    expect(args.data.lastUsedAt).toBeInstanceOf(Date);
    // The conditional where is what stops a second instance writing inside the window.
    expect(args.where).toMatchObject({
      id: 'pat-usage',
      OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: expect.any(Date) } }],
    });
  });

  it('does not write again inside the throttle window', async () => {
    const { principal, updateMany } = await authenticateWith(
      new Date(Date.now() - 60_000),
      async () => ({ count: 1 }),
    );
    expect(principal).not.toBeNull();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('refreshes a timestamp older than the window', async () => {
    const { updateMany } = await authenticateWith(
      new Date(Date.now() - PAT_LAST_USED_WRITE_INTERVAL_MS - 1_000),
      async () => ({ count: 1 }),
    );
    expect(updateMany).toHaveBeenCalledTimes(1);
  });

  it('still authenticates when the usage write fails', async () => {
    const { principal } = await authenticateWith(null, async () => {
      throw new Error('write stalled');
    });
    expect(principal).toMatchObject({ credentialId: 'pat-usage' });
  });
});
