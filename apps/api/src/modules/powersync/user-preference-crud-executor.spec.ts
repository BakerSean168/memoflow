import { describe, expect, it, vi } from 'vitest';
import {
  PowerSyncPreferenceConflictError,
  executeUserPreferenceCrudOperation,
} from './user-preference-crud-executor';

function preferenceRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'pref-1',
    identityId: 'identity-1',
    namespace: 'presentation',
    payload: { theme: 'dark', language: 'zh-CN' },
    revision: 1,
    createdAt: new Date('2026-09-09T00:00:00.000Z'),
    updatedAt: new Date('2026-09-09T00:00:00.000Z'),
    ...overrides,
  };
}

function createTx() {
  return {
    userPreferenceRecord: {
      findUnique: vi.fn(),
      createMany: vi.fn().mockResolvedValue({ count: 1 }),
      updateMany: vi.fn(),
    },
  };
}

const put = {
  op: 'PUT' as const,
  id: 'pref-1',
  data: {
    identity_id: 'attacker-controlled',
    namespace: 'presentation',
    payload: JSON.stringify({ theme: 'dark', language: 'zh-CN' }),
    revision: 1,
    created_at: '2026-09-09T00:00:00.000Z',
    updated_at: '2026-09-09T00:00:00.000Z',
  },
};

describe('canonical preference PowerSync upload CAS', () => {
  it('creates revision 1 with authenticated identity and decoded strict payload', async () => {
    const tx = createTx();

    await executeUserPreferenceCrudOperation(tx, 'identity-1', put);

    expect(tx.userPreferenceRecord.createMany).toHaveBeenCalledWith({
      skipDuplicates: true,
      data: {
        id: 'pref-1',
        identityId: 'identity-1',
        namespace: 'presentation',
        // Legacy payloads without an accent persist the canonical brand-gold default.
        payload: {
          theme: 'dark',
          language: 'zh-CN',
          accent: 'brand-gold',
          lightAccent: 'brand-gold',
          darkAccent: 'brand-gold',
        },
        revision: 1,
        createdAt: '2026-09-09T00:00:00.000Z',
        updatedAt: '2026-09-09T00:00:00.000Z',
      },
    });
  });

  it('round-trips an explicit accent through create and conflict read-back', async () => {
    const tx = createTx();
    const payload = { theme: 'light', language: 'zh-CN', accent: 'violet' };
    const canonicalPayload = {
      ...payload,
      lightAccent: 'violet',
      darkAccent: 'violet',
    };
    tx.userPreferenceRecord.createMany.mockResolvedValue({ count: 0 });
    tx.userPreferenceRecord.findUnique.mockResolvedValue(preferenceRow({ id: 'winner', payload }));

    await expect(
      executeUserPreferenceCrudOperation(tx, 'identity-1', {
        ...put,
        data: { ...put.data, payload: JSON.stringify(payload) },
      }),
    ).rejects.toMatchObject({
      code: 'preference_revision_conflict',
      latest: { revision: 1, preferences: payload },
    });
    expect(tx.userPreferenceRecord.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ payload: canonicalPayload }),
      }),
    );
  });

  it('rejects a new row that tries to start above revision 1', async () => {
    const tx = createTx();
    await expect(
      executeUserPreferenceCrudOperation(tx, 'identity-1', {
        ...put,
        data: { ...put.data, revision: 2 },
      }),
    ).rejects.toThrow(/start at revision 1/);
    expect(tx.userPreferenceRecord.createMany).not.toHaveBeenCalled();
  });

  it('turns a concurrent unique create into an explicit revision conflict', async () => {
    const tx = createTx();
    tx.userPreferenceRecord.createMany.mockResolvedValue({ count: 0 });
    tx.userPreferenceRecord.findUnique.mockResolvedValue(
      preferenceRow({ id: 'winner', payload: { theme: 'light', language: 'zh-CN' } }),
    );

    await expect(executeUserPreferenceCrudOperation(tx, 'identity-1', put)).rejects.toMatchObject({
      name: 'PowerSyncPreferenceConflictError',
      expectedRevision: 0,
      latest: {
        revision: 1,
        preferences: { theme: 'light', language: 'zh-CN', accent: 'brand-gold' },
      },
    });
  });

  it('accepts an identical canonical-ID replay without increasing revision', async () => {
    const tx = createTx();
    tx.userPreferenceRecord.createMany.mockResolvedValue({ count: 0 });
    tx.userPreferenceRecord.findUnique.mockResolvedValue(preferenceRow());
    await expect(
      executeUserPreferenceCrudOperation(tx, 'identity-1', put),
    ).resolves.toBeUndefined();
    expect(tx.userPreferenceRecord.updateMany).not.toHaveBeenCalled();
  });

  it('keeps a same-value different-ID replay explicit until the client can canonicalize', async () => {
    const tx = createTx();
    tx.userPreferenceRecord.createMany.mockResolvedValue({ count: 0 });
    tx.userPreferenceRecord.findUnique.mockResolvedValue(preferenceRow({ id: 'winner' }));
    await expect(executeUserPreferenceCrudOperation(tx, 'identity-1', put)).rejects.toMatchObject({
      code: 'preference_revision_conflict',
      canonicalId: 'winner',
      reason: 'canonical_id_mismatch',
      latest: { revision: 1 },
    });
  });

  it('does not read a foreign-owned ID when a primary-key collision skips insertion', async () => {
    const tx = createTx();
    tx.userPreferenceRecord.createMany.mockResolvedValue({ count: 0 });
    tx.userPreferenceRecord.findUnique.mockResolvedValue(null);
    await expect(executeUserPreferenceCrudOperation(tx, 'identity-1', put)).rejects.toThrow(
      /no canonical row exists/,
    );
    expect(tx.userPreferenceRecord.findUnique).toHaveBeenCalledExactlyOnceWith({
      where: { identityId_namespace: { identityId: 'identity-1', namespace: 'presentation' } },
    });
  });

  it('patches through updateMany with the previous revision as the atomic fence', async () => {
    const tx = createTx();
    tx.userPreferenceRecord.findUnique.mockResolvedValue(preferenceRow());
    tx.userPreferenceRecord.updateMany.mockResolvedValue({ count: 1 });

    await executeUserPreferenceCrudOperation(tx, 'identity-1', {
      op: 'PATCH',
      id: 'pref-1',
      data: {
        payload: JSON.stringify({ theme: 'light', language: 'zh-CN', accent: 'ocean-blue' }),
        revision: 2,
        updated_at: '2026-09-09T00:01:00.000Z',
      },
    });

    expect(tx.userPreferenceRecord.updateMany).toHaveBeenCalledWith({
      where: { id: 'pref-1', identityId: 'identity-1', revision: 1 },
      data: {
        payload: {
          theme: 'light',
          language: 'zh-CN',
          accent: 'ocean-blue',
          lightAccent: 'ocean-blue',
          darkAccent: 'ocean-blue',
        },
        revision: 2,
        updatedAt: '2026-09-09T00:01:00.000Z',
      },
    });
  });

  it('accepts a replayed patch whose commit response was lost (same revision, same payload)', async () => {
    const tx = createTx();
    tx.userPreferenceRecord.findUnique.mockResolvedValue(
      preferenceRow({
        revision: 2,
        payload: { theme: 'light', language: 'zh-CN', accent: 'ocean-blue' },
      }),
    );

    await expect(
      executeUserPreferenceCrudOperation(tx, 'identity-1', {
        op: 'PATCH',
        id: 'pref-1',
        data: {
          payload: JSON.stringify({ theme: 'light', language: 'zh-CN', accent: 'ocean-blue' }),
          revision: 2,
          updated_at: '2026-09-09T00:01:00.000Z',
        },
      }),
    ).resolves.toBeUndefined();
    expect(tx.userPreferenceRecord.updateMany).not.toHaveBeenCalled();
  });

  it('accepts a replay that lands between read and conditional update', async () => {
    const tx = createTx();
    const applied = preferenceRow({
      revision: 2,
      payload: { theme: 'light', language: 'zh-CN', accent: 'ocean-blue' },
    });
    tx.userPreferenceRecord.findUnique
      .mockResolvedValueOnce(preferenceRow({ revision: 1 }))
      .mockResolvedValueOnce(applied);
    tx.userPreferenceRecord.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      executeUserPreferenceCrudOperation(tx, 'identity-1', {
        op: 'PATCH',
        id: 'pref-1',
        data: {
          payload: JSON.stringify({ theme: 'light', language: 'zh-CN', accent: 'ocean-blue' }),
          revision: 2,
        },
      }),
    ).resolves.toBeUndefined();
  });

  it('rejects a stale incoming patch before any write', async () => {
    const tx = createTx();
    tx.userPreferenceRecord.findUnique.mockResolvedValue(preferenceRow({ revision: 2 }));

    await expect(
      executeUserPreferenceCrudOperation(tx, 'identity-1', {
        op: 'PATCH',
        id: 'pref-1',
        data: {
          payload: JSON.stringify({ theme: 'light', language: 'zh-CN' }),
          revision: 2,
        },
      }),
    ).rejects.toBeInstanceOf(PowerSyncPreferenceConflictError);
    expect(tx.userPreferenceRecord.updateMany).not.toHaveBeenCalled();
  });

  it('re-reads latest after a race between read and conditional update', async () => {
    const tx = createTx();
    tx.userPreferenceRecord.findUnique
      .mockResolvedValueOnce(preferenceRow({ revision: 1 }))
      .mockResolvedValueOnce(
        preferenceRow({
          revision: 2,
          payload: { theme: 'auto', language: 'zh-CN', accent: 'rose-red' },
        }),
      );
    tx.userPreferenceRecord.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      executeUserPreferenceCrudOperation(tx, 'identity-1', {
        op: 'PATCH',
        id: 'pref-1',
        data: {
          payload: JSON.stringify({ theme: 'light', language: 'zh-CN' }),
          revision: 2,
        },
      }),
    ).rejects.toMatchObject({
      expectedRevision: 1,
      latest: {
        revision: 2,
        preferences: { theme: 'auto', language: 'zh-CN', accent: 'rose-red' },
      },
    });
  });

  it('strictly rejects invalid namespace payloads before persistence', async () => {
    const tx = createTx();
    tx.userPreferenceRecord.findUnique.mockResolvedValue(preferenceRow());

    await expect(
      executeUserPreferenceCrudOperation(tx, 'identity-1', {
        op: 'PATCH',
        id: 'pref-1',
        data: {
          payload: JSON.stringify({ theme: 'light', language: 'zh-CN', typo: true }),
          revision: 2,
        },
      }),
    ).rejects.toThrow();
    expect(tx.userPreferenceRecord.updateMany).not.toHaveBeenCalled();
  });

  it('does not expose row deletion as a preference reset shortcut', async () => {
    const tx = createTx();
    await expect(
      executeUserPreferenceCrudOperation(tx, 'identity-1', {
        op: 'DELETE',
        id: 'pref-1',
      }),
    ).rejects.toThrow(/Deleting canonical preference rows/);
  });
});
