import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PowerSyncDatabase } from '@powersync/node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  AIEventMap,
  AIProviderConnectionServerDTO,
  AIProviderCredentialRef,
} from '@memoflow/ai-contracts';
import { ConversationStatus } from '@memoflow/ai-contracts';
import { createTypedEventSubscriber, eventBus, IdentityId } from '@memoflow/utils/domain';
import { AISecretCipher } from '../../security/ai-secret-cipher';
import { UpdateAIProviderUseCase } from '../../../application/use-cases/commands/update-ai-provider.use-case';
import { UpdateConversationUseCase } from '../../../application/use-cases/commands/update-conversation.use-case';
import { AIConversation } from '../../../domain/aggregates/ai-conversation';
import type { IAIProviderConfigRepository } from '../../../domain/repositories/i-ai-provider-config-repository';
import { PowerSyncAIConversationRepository } from './ai-conversation-powersync.repository';
import { ConversationEventsPowerSync } from './conversation-events.powersync';
import { PowerSyncAIProviderSecretVault } from './ai-provider-secret-powersync.vault';
import { PowerSyncAIProviderOnboardingSessionRepository } from './ai-provider-onboarding-session-powersync.repository';
import { PowerSyncAIProviderConfigRepository } from './ai-provider-config-powersync.repository';
import { PowerSyncAIProviderOnboardingCommitAdapter } from './ai-provider-onboarding-commit-powersync.adapter';

let db: PowerSyncDatabase;
let dbPath: string;
let vault: PowerSyncAIProviderSecretVault;
let sessions: PowerSyncAIProviderOnboardingSessionRepository;
const now = 1750000000000;
const provider = {
  id: 'provider',
  identityId: 'identity',
  name: 'Example',
  providerDefinitionId: 'openai',
  baseUrl: 'https://example.test/v1',
  credentialRef: 'new',
  defaultModel: 'model',
  isActive: true,
  isDefault: true,
  priority: 100,
  version: 8,
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
} as AIProviderConnectionServerDTO;
const replaceInput = {
  identityId: 'identity',
  onboardingId: 'session',
  targetProviderId: 'provider',
  expectedVersion: 7,
  replacement: provider,
  previousCredentialRef: 'old' as AIProviderCredentialRef,
  now,
};

beforeEach(async () => {
  const { PowerSyncAppSchema } = await import('@memoflow/powersync-schema');
  dbPath = path.join(os.tmpdir(), `memoflow-ai-${randomUUID()}.db`);
  db = new PowerSyncDatabase({
    schema: PowerSyncAppSchema,
    database: { dbFilename: dbPath },
  });
  await db.waitForReady();
  for (const table of [
    'ai_provider_secrets',
    'ai_provider_onboarding_sessions',
    'ai_provider_configs',
  ]) {
    expect(await db.get('SELECT type FROM sqlite_master WHERE name = ?', [table])).toEqual({
      type: 'view',
    });
  }
  vault = new PowerSyncAIProviderSecretVault(
    db,
    new AISecretCipher('test-only-key-material-at-least-32-characters'),
  );
  sessions = new PowerSyncAIProviderOnboardingSessionRepository(db);
});
afterEach(async () => {
  await db.close();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${dbPath}${suffix}`, { force: true });
});
async function secret(id = 'new') {
  await db.execute(
    'INSERT INTO ai_provider_secrets (id, identity_id, encrypted_value, expires_at, revoked_at) VALUES (?, ?, ?, ?, NULL)',
    [id, 'identity', 'test-ciphertext', now + 100],
  );
}
async function session(target: string | null = null, baseUrl = provider.baseUrl) {
  await sessions.create({
    id: 'session',
    identityId: 'identity',
    catalogId: 'openai',
    baseUrl,
    targetProviderId: target,
    credentialRef: provider.credentialRef,
    credentialStatus: 'valid',
    discoveryStatus: 'succeeded',
    models: [],
    expiresAt: now + 100,
    now,
  });
}
async function currentProvider() {
  const instant = new Date(now).toISOString();
  await db.execute(
    `INSERT INTO ai_provider_configs (id, identity_id, name, base_url, credential_ref, version, is_active, is_default, created_at, updated_at, deleted_at) VALUES ('provider', 'identity', 'Example', ?, 'old', 7, 1, 0, ?, ?, NULL)`,
    [provider.baseUrl, instant, instant],
  );
}
const snapshot = async () =>
  Promise.all(
    ['ai_provider_secrets', 'ai_provider_onboarding_sessions', 'ai_provider_configs'].map((table) =>
      db.getAll(`SELECT * FROM ${table} ORDER BY id`),
    ),
  );

describe('#20 secret vault on real PowerSync', () => {
  it('replaces a usable credential and resolves the new encrypted value', async () => {
    const credentialRef = await vault.store({
      identityId: 'identity',
      value: 'before',
    });
    await expect(
      vault.replace({
        identityId: 'identity',
        credentialRef,
        value: 'after',
        now,
      }),
    ).resolves.toBeUndefined();
    expect(await vault.resolve({ identityId: 'identity', credentialRef, now })).toEqual({
      value: 'after',
    });
  });
  it.each(['missing', 'foreign', 'expired', 'revoked'])(
    'rejects %s replace without writes',
    async (kind) => {
      await secret();
      if (kind === 'expired')
        await db.execute('UPDATE ai_provider_secrets SET expires_at = ?', [now]);
      if (kind === 'revoked')
        await db.execute('UPDATE ai_provider_secrets SET revoked_at = ?', [now]);
      const before = await snapshot();
      await expect(
        vault.replace({
          identityId: kind === 'foreign' ? 'foreign' : 'identity',
          credentialRef: (kind === 'missing' ? 'missing' : 'new') as never,
          value: 'after',
          now,
        }),
      ).rejects.toThrow('AI provider credential is unavailable');
      expect(await snapshot()).toEqual(before);
    },
  );
  it('revokes once, permits replay, and rejects missing/foreign references', async () => {
    await secret();
    const input = {
      identityId: 'identity',
      credentialRef: 'new' as never,
      now,
    };
    await vault.revoke(input);
    expect(await db.get('SELECT revoked_at FROM ai_provider_secrets')).toEqual({
      revoked_at: now,
    });
    await vault.revoke({ ...input, now: now + 1 });
    expect(await db.get('SELECT revoked_at FROM ai_provider_secrets')).toEqual({
      revoked_at: now,
    });
    await expect(vault.revoke({ ...input, identityId: 'foreign' })).rejects.toThrow(
      'AI provider credential is unavailable',
    );
    await expect(vault.revoke({ ...input, credentialRef: 'missing' as never })).rejects.toThrow(
      'AI provider credential is unavailable',
    );
  });
});
describe('#21 onboarding session on real PowerSync', () => {
  it('marks verified models and deduplicates replay', async () => {
    await session();
    const input = {
      identityId: 'identity',
      onboardingId: 'session',
      modelId: 'model',
      now,
    };
    expect((await sessions.markModelVerified(input))?.verifiedModelIds).toEqual(['model']);
    expect((await sessions.markModelVerified(input))?.verifiedModelIds).toEqual(['model']);
  });
  it('consumes exactly once', async () => {
    await session();
    const input = { identityId: 'identity', onboardingId: 'session', now };
    expect(await sessions.markConsumed(input)).toBe(true);
    expect(await sessions.markConsumed(input)).toBe(false);
  });
  it.each(['foreign', 'expired', 'consumed', 'missing'])(
    'refuses %s session mutations',
    async (kind) => {
      await session();
      if (kind === 'expired')
        await db.execute('UPDATE ai_provider_onboarding_sessions SET expires_at = ?', [now]);
      if (kind === 'consumed')
        await db.execute('UPDATE ai_provider_onboarding_sessions SET consumed_at = ?', [now]);
      const before = await snapshot();
      const input = {
        identityId: kind === 'foreign' ? 'foreign' : 'identity',
        onboardingId: kind === 'missing' ? 'missing' : 'session',
        now,
      };
      expect(await sessions.markModelVerified({ ...input, modelId: 'model' })).toBeNull();
      expect(await sessions.markConsumed(input)).toBe(false);
      expect(await snapshot()).toEqual(before);
    },
  );
});
describe('#22 provider default on real PowerSync', () => {
  it('sets the default and increments the stored version', async () => {
    await currentProvider();
    expect(
      await new PowerSyncAIProviderConfigRepository(db).setDefaultForIdentity(
        'identity',
        'provider',
      ),
    ).toBe('SET');
    expect(await db.get('SELECT is_default, version FROM ai_provider_configs')).toEqual({
      is_default: 1,
      version: 8,
    });
  });
  it('rejects stale metadata after a default switch without touching unrelated versions', async () => {
    await currentProvider();
    await db.execute(`INSERT INTO ai_provider_configs (id, identity_id, name, is_active, is_default, version)
       VALUES ('old', 'identity', 'Former', 1, 1, 4), ('other', 'identity', 'Other', 1, 0, 5)`);
    const repo = new PowerSyncAIProviderConfigRepository(db);
    expect(await repo.setDefaultForIdentity('identity', 'provider')).toBe('SET');
    expect(
      await repo.updateEditableFields({
        identityId: 'identity',
        id: 'old',
        expectedVersion: 4,
        fields: { name: 'Renamed', isActive: true },
        updatedAt: now,
      }),
    ).toBe('CONFLICT');
    expect(
      await repo.updateEditableFields({
        identityId: 'identity',
        id: 'provider',
        expectedVersion: 8,
        fields: { name: 'Renamed', isActive: true },
        updatedAt: now,
      }),
    ).toBe('UPDATED');
    expect(
      await db.getAll('SELECT id, version, is_default FROM ai_provider_configs ORDER BY id'),
    ).toEqual([
      { id: 'old', version: 5, is_default: 0 },
      { id: 'other', version: 5, is_default: 0 },
      { id: 'provider', version: 9, is_default: 1 },
    ]);
  });

  it.each(['foreign', 'inactive', 'deleted', 'missing'])(
    'preserves rows for %s default target',
    async (kind) => {
      await currentProvider();
      if (kind === 'inactive') await db.execute('UPDATE ai_provider_configs SET is_active = 0');
      if (kind === 'deleted')
        await db.execute("UPDATE ai_provider_configs SET deleted_at = 'deleted'");
      const before = await snapshot();
      expect(
        await new PowerSyncAIProviderConfigRepository(db).setDefaultForIdentity(
          kind === 'foreign' ? 'foreign' : 'identity',
          kind === 'missing' ? 'missing' : 'provider',
        ),
      ).toBe('NOT_FOUND');
      expect(await snapshot()).toEqual(before);
    },
  );
});
describe('#23 onboarding commit on real PowerSync', () => {
  it('creates once, activates the secret and refuses replay', async () => {
    await session();
    await secret();
    const adapter = new PowerSyncAIProviderOnboardingCommitAdapter(db);
    const input = {
      identityId: 'identity',
      onboardingId: 'session',
      provider,
      now,
    };
    expect(await adapter.commit(input)).toBe('COMMITTED');
    expect(await db.get('SELECT expires_at FROM ai_provider_secrets')).toEqual({
      expires_at: null,
    });
    expect(await db.get('SELECT consumed_at FROM ai_provider_onboarding_sessions')).toEqual({
      consumed_at: now,
    });
    expect(await db.getAll('SELECT id FROM ai_provider_configs')).toEqual([{ id: 'provider' }]);
    expect(await adapter.commit(input)).toBe('SESSION_UNAVAILABLE');
  });
  it('rolls back creation when the secret is unavailable', async () => {
    await session();
    const before = await snapshot();
    await expect(
      new PowerSyncAIProviderOnboardingCommitAdapter(db).commit({
        identityId: 'identity',
        onboardingId: 'session',
        provider,
        now,
      }),
    ).rejects.toThrow('AI provider credential is unavailable');
    expect(await snapshot()).toEqual(before);
  });
  it('replaces atomically, activates new and revokes old secret', async () => {
    await session('provider');
    await currentProvider();
    await secret();
    await secret('old');
    const adapter = new PowerSyncAIProviderOnboardingCommitAdapter(db);
    expect(await adapter.replace(replaceInput)).toBe('REPLACED');
    expect(await db.get('SELECT version, credential_ref FROM ai_provider_configs')).toEqual({
      version: 8,
      credential_ref: 'new',
    });
    expect(await db.get("SELECT expires_at FROM ai_provider_secrets WHERE id = 'new'")).toEqual({
      expires_at: null,
    });
    expect(await db.get("SELECT revoked_at FROM ai_provider_secrets WHERE id = 'old'")).toEqual({
      revoked_at: now,
    });
    expect(await adapter.replace(replaceInput)).toBe('SESSION_UNAVAILABLE');
  });
  it('keeps a replaced Provider readable through the ISO persistence contract', async () => {
    await session('provider');
    await currentProvider();
    await secret();
    await secret('old');
    const repository = new PowerSyncAIProviderConfigRepository(db);

    expect(await new PowerSyncAIProviderOnboardingCommitAdapter(db).replace(replaceInput)).toBe(
      'REPLACED',
    );

    expect(await db.get('SELECT updated_at FROM ai_provider_configs')).toEqual({
      updated_at: new Date(now).toISOString(),
    });
    await expect(repository.findByIdForIdentity('identity', 'provider')).resolves.toMatchObject({
      baseUrl: provider.baseUrl,
      credentialRef: 'new',
      defaultModel: 'model',
      version: 8,
      updatedAt: now,
    });
    await expect(repository.findByIdentityId('identity')).resolves.toHaveLength(1);
  });
  it.each(['new', 'old'])(
    'rolls back replacement when %s secret is unavailable',
    async (missing) => {
      await session('provider');
      await currentProvider();
      await secret(missing === 'new' ? 'old' : 'new');
      const before = await snapshot();
      await expect(
        new PowerSyncAIProviderOnboardingCommitAdapter(db).replace(replaceInput),
      ).rejects.toThrow('AI provider credential is unavailable');
      expect(await snapshot()).toEqual(before);
    },
  );
  it.each(['version', 'foreign', 'expired', 'binding', 'provider'])(
    'rejects %s replacement without consuming session',
    async (kind) => {
      await session(kind === 'binding' ? null : 'provider');
      await currentProvider();
      if (kind === 'expired')
        await db.execute('UPDATE ai_provider_onboarding_sessions SET expires_at = ?', [now]);
      if (kind === 'provider') await db.execute('DELETE FROM ai_provider_configs');
      const before = await snapshot();
      expect(
        await new PowerSyncAIProviderOnboardingCommitAdapter(db).replace({
          ...replaceInput,
          expectedVersion: kind === 'version' ? 6 : 7,
          identityId: kind === 'foreign' ? 'foreign' : 'identity',
        }),
      ).toBe(
        kind === 'version'
          ? 'CONFLICT'
          : kind === 'provider'
            ? 'PROVIDER_NOT_FOUND'
            : 'SESSION_UNAVAILABLE',
      );
      expect(await snapshot()).toEqual(before);
    },
  );
});

describe('#24 ordinary provider edits on real PowerSync', () => {
  it('rejects a late rename instead of overwriting a newer connection replacement', async () => {
    await session('provider', 'https://new.example.test/v1');
    await currentProvider();
    await secret();
    await secret('old');
    const repository = new PowerSyncAIProviderConfigRepository(db);
    // Window A reads the Provider before the replacement commits.
    const observed = await repository.findByIdForIdentity('identity', 'provider');
    expect(observed).toMatchObject({ version: 7, credentialRef: 'old' });

    expect(
      await new PowerSyncAIProviderOnboardingCommitAdapter(db).replace({
        ...replaceInput,
        replacement: {
          ...provider,
          baseUrl: 'https://new.example.test/v1',
          credentialRef: 'new' as AIProviderConnectionServerDTO['credentialRef'],
          defaultModel: 'model-new',
          version: 8,
        },
      }),
    ).toBe('REPLACED');

    // Window A submits its stale snapshot after the replacement already committed.
    const repositoryServingStaleSnapshot = new Proxy(repository, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver) as unknown;
        if (typeof value !== 'function') return value;
        if (property === 'findByIdForIdentity') return async () => observed;
        return value.bind(target);
      },
    }) as IAIProviderConfigRepository;

    const result = await new UpdateAIProviderUseCase(repositoryServingStaleSnapshot).execute(
      'identity',
      'provider',
      { name: 'Renamed' },
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('CONFLICT');
    expect(
      await db.get(
        'SELECT name, base_url, credential_ref, default_model, version FROM ai_provider_configs WHERE id = ?',
        ['provider'],
      ),
    ).toEqual({
      name: 'Example',
      base_url: 'https://new.example.test/v1',
      credential_ref: 'new',
      default_model: 'model-new',
      version: 8,
    });
  });

  it('does not resurrect a Provider deleted between the edit read and write', async () => {
    await currentProvider();
    const repository = new PowerSyncAIProviderConfigRepository(db);
    const repositoryDeletingBeforeWrite = new Proxy(repository, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver) as unknown;
        if (typeof value !== 'function') return value;
        if (property !== 'save' && property !== 'updateEditableFields') return value.bind(target);
        return async (...args: unknown[]) => {
          await target.delete('identity', 'provider');
          return (value as (...input: unknown[]) => unknown).apply(target, args);
        };
      },
    }) as IAIProviderConfigRepository;

    const result = await new UpdateAIProviderUseCase(repositoryDeletingBeforeWrite).execute(
      'identity',
      'provider',
      { name: 'Late rename' },
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(['CONFLICT', 'NOT_FOUND']).toContain(result.error.code);
    const row = (await db.get('SELECT name, deleted_at FROM ai_provider_configs WHERE id = ?', [
      'provider',
    ])) as { name: string; deleted_at: string | null };
    expect(row.name).toBe('Example');
    expect(row.deleted_at).not.toBeNull();
  });

  it('applies a normal rename without touching connection material', async () => {
    await currentProvider();
    const repository = new PowerSyncAIProviderConfigRepository(db);

    const result = await new UpdateAIProviderUseCase(repository).execute('identity', 'provider', {
      name: ' Renamed ',
    });

    expect(result).toMatchObject({
      ok: true,
      data: {
        name: 'Renamed',
        version: 8,
        baseUrl: provider.baseUrl,
        credentialRef: 'old',
        defaultModel: null,
      },
    });
    expect(
      await db.get(
        'SELECT name, base_url, credential_ref, default_model, version FROM ai_provider_configs WHERE id = ?',
        ['provider'],
      ),
    ).toEqual({
      name: 'Renamed',
      base_url: provider.baseUrl,
      credential_ref: 'old',
      default_model: null,
      version: 8,
    });
  });
});

describe('#12 conversation shell on real PowerSync', () => {
  const SHELL_IDENTITY = '550e8400-e29b-41d4-a716-446655440000';
  const SHELL_FOREIGN = '550e8400-e29b-41d4-a716-446655440001';
  const shellEventTypes = [
    'ai:conversation-updated',
    'ai:conversation-status-changed',
  ] as const satisfies ReadonlyArray<keyof AIEventMap>;

  function captureShellEvents() {
    const received: string[] = [];
    const subscriber = createTypedEventSubscriber<AIEventMap>(eventBus);
    const handlers = shellEventTypes.map((eventType) => {
      const handler = () => received.push(eventType);
      subscriber.on(eventType, handler);
      return { eventType, handler };
    });
    return {
      received,
      dispose: () =>
        handlers.forEach(({ eventType, handler }) => subscriber.off(eventType, handler)),
    };
  }

  it('renames and archives the shell without a false conflict and captures the events', async () => {
    const events = new ConversationEventsPowerSync(db);
    const repo = new PowerSyncAIConversationRepository(db, events);
    const update = new UpdateConversationUseCase(repo);
    const published = captureShellEvents();
    try {
      const conversation = AIConversation.create({ identityId: SHELL_IDENTITY, name: 'Original' });
      await repo.save(conversation);
      const id = String(conversation.id);

      expect(
        await update.execute(SHELL_IDENTITY, id, { name: 'Renamed', expectedVersion: 1 }),
      ).toMatchObject({ ok: true, data: { name: 'Renamed', version: 3 } });
      expect(await db.get('SELECT name, version FROM ai_conversations WHERE id = ?', [id])).toEqual(
        {
          name: 'Renamed',
          version: 3,
        },
      );

      expect(await update.execute(SHELL_IDENTITY, id, { status: 'Archived' })).toMatchObject({
        ok: true,
        data: { status: 'Archived' },
      });
      expect(await db.get('SELECT status FROM ai_conversations WHERE id = ?', [id])).toEqual({
        status: 'Archived',
      });

      expect(published.received).toEqual([
        'ai:conversation-updated',
        'ai:conversation-status-changed',
      ]);
      const changes = await events.read(SHELL_IDENTITY, 0);
      expect(changes.map((change) => change.resourceVersion)).toEqual([1, 2, 3]);
      expect(changes.map((change) => change.data.conversation?.name)).toEqual([
        'Original',
        'Renamed',
        'Renamed',
      ]);
      expect(changes.map((change) => change.data.conversation?.status)).toEqual([
        'Active',
        'Active',
        'Archived',
      ]);
    } finally {
      published.dispose();
      await events.dispose();
    }
  });

  it('reports a stale version as a conflict and leaves the stored shell untouched', async () => {
    const events = new ConversationEventsPowerSync(db);
    const repo = new PowerSyncAIConversationRepository(db, events);
    const update = new UpdateConversationUseCase(repo);
    try {
      const conversation = AIConversation.create({ identityId: SHELL_IDENTITY, name: 'Original' });
      await repo.save(conversation);
      const id = String(conversation.id);
      const renamed = (await repo.findByIdForIdentity(SHELL_IDENTITY, id))!;
      renamed.rename('Renamed');
      expect(await repo.saveTitle(renamed, 1)).toBe(true);

      const stale = (await repo.findByIdForIdentity(SHELL_IDENTITY, id))!;
      stale.rename('Stale');
      expect(await repo.saveTitle(stale, 1)).toBe(false);
      expect(await db.get('SELECT name, version FROM ai_conversations WHERE id = ?', [id])).toEqual(
        {
          name: 'Renamed',
          version: 3,
        },
      );

      expect(
        await update.execute(SHELL_IDENTITY, id, { name: 'Stale again', expectedVersion: 1 }),
      ).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
      expect(await db.get('SELECT name FROM ai_conversations WHERE id = ?', [id])).toEqual({
        name: 'Renamed',
      });
    } finally {
      await events.dispose();
    }
  });

  it('refuses a deleted or foreign shell without writing', async () => {
    const events = new ConversationEventsPowerSync(db);
    const repo = new PowerSyncAIConversationRepository(db, events);
    try {
      const conversation = AIConversation.create({ identityId: SHELL_IDENTITY, name: 'Original' });
      await repo.save(conversation);
      const id = String(conversation.id);
      await repo.delete(SHELL_IDENTITY, id);
      const deleted = (await repo.findByIdForIdentity(SHELL_IDENTITY, id, {
        includeDeleted: true,
      }))!;
      deleted.updateStatus(ConversationStatus.Active);
      expect(await repo.saveStatus(deleted, deleted.version)).toBe(false);

      const foreign = AIConversation.load({
        id: conversation.id,
        identityId: IdentityId.of(SHELL_FOREIGN),
        name: 'Original',
        status: ConversationStatus.Active,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
        version: 1,
      });
      foreign.updateStatus(ConversationStatus.Archived);
      expect(await repo.saveStatus(foreign, 1)).toBe(false);

      expect(await db.get('SELECT status FROM ai_conversations WHERE id = ?', [id])).toEqual({
        status: 'Archived',
      });
    } finally {
      await events.dispose();
    }
  });
});

describe('real-table lease exception', () => {
  it('keeps rowsAffected CAS on the self-created lease table', async () => {
    const { AiGoalSurfaceLeasePowerSyncRepository } =
      await import('./ai-goal-surface-lease.powersync');
    const lease = new AiGoalSurfaceLeasePowerSyncRepository(db);
    const input = {
      identityId: 'identity',
      runId: 'run',
      token: 'token',
      now,
      expiresAt: now + 100,
    };
    const grant = await lease.claim(input);
    expect(
      await db.get("SELECT type FROM sqlite_master WHERE name = 'ai_goal_surface_leases'"),
    ).toEqual({ type: 'table' });
    expect(grant?.fence).toBe(1);
    expect(await lease.renew({ ...input, fence: 1 })).toBe(true);
    expect(await lease.renew({ ...input, fence: 2 })).toBe(false);
    expect(await lease.release({ ...input, fence: 2 })).toBe(false);
    expect(await lease.release({ ...input, fence: 1 })).toBe(true);
  });
});
