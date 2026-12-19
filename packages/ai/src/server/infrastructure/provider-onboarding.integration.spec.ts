import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanAll,
  disconnectPrisma,
  getPrisma,
  seedAccount,
} from '@memoflow/test-utils/setup/integration-helpers';
import { createAIModule } from './ai.module';
import { createAIPrismaRepositories } from './prisma';
import { OpenAICompatibleModelCatalogGateway } from './gateways/openai-compatible-model-catalog.gateway';

let owner: string;
let foreign: string;
let repositories: ReturnType<typeof createAIPrismaRepositories>;
let instance: ReturnType<typeof createAIModule>;

const secret = 'provider-http-key-alpha';
const replacementSecret = 'provider-http-key-beta';
beforeEach(async () => {
  vi.stubEnv('AI_PROVIDER_ENCRYPTION_KEY', 'provider-http-test-encryption-key-32-bytes');
  await cleanAll();
  owner = (await seedAccount()).id;
  foreign = (await seedAccount()).id;
  repositories = createAIPrismaRepositories(await getPrisma());
  instance = createAIModule(repositories);
});
afterEach(async () => {
  await instance?.dispose();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(disconnectPrisma);
function context(identityId = owner) {
  const requestId = randomUUID();
  return {
    identityId,
    requestId,
    traceId: requestId,
    startedAt: Date.now(),
    source: 'system' as const,
  };
}

async function verifiedSession(value = secret, targetProviderId?: string) {
  const now = Date.now();
  const credentialRef = await repositories.providerSecretVault.store({
    identityId: owner,
    value,
    expiresAt: now + 60_000,
  });
  const onboardingId = `onboarding_${randomUUID()}`;
  await repositories.providerOnboardingSessionRepository.create({
    id: onboardingId,
    identityId: owner,
    catalogId: 'custom',
    baseUrl: 'https://8.8.8.8/v1',
    credentialRef,
    credentialStatus: 'valid',
    discoveryStatus: 'available',
    models: [
      { id: 'model-alpha', name: 'Alpha' },
      { id: 'model-beta', name: 'Beta' },
    ],
    targetProviderId,
    now,
    expiresAt: now + 60_000,
  });
  return { onboardingId, credentialRef };
}

describe('PostgreSQL provider ownership and credential lifecycle', () => {
  it('commits a verified session once, requires explicit advertised selection and never exposes secrets', async () => {
    const db = await getPrisma();
    vi.spyOn(OpenAICompatibleModelCatalogGateway.prototype, 'listModels').mockImplementation(
      async (input) => {
        expect(input.apiKey).toBe(secret);
        return [{ id: 'model-alpha', name: 'Alpha' }];
      },
    );
    const providers = instance.providerManagement;
    const probe = await providers.probeProviderConnection(
      {
        catalogId: 'custom',
        baseUrl: 'https://8.8.8.8/v1',
        apiKey: secret,
      },
      context(),
    );
    expect(probe.ok).toBe(true);
    if (!probe.ok) throw new Error(probe.error.code);
    expect(JSON.stringify(probe)).not.toContain(secret);
    expect(await db.aiProviderConfig.count()).toBe(0);
    const persisted = await db.aiProviderOnboardingSession.findUniqueOrThrow({
      where: { id: probe.data.onboardingId },
    });
    const session = { onboardingId: persisted.id, credentialRef: persisted.credentialRef };
    const body = {
      onboardingId: session.onboardingId,
      name: 'Test Provider',
      defaultModelId: 'model-alpha',
      isDefault: true,
    };
    expect(await providers.commitProviderOnboarding(body, context(foreign))).toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND' },
    });
    expect(
      await providers.commitProviderOnboarding(
        { ...body, defaultModelId: 'unadvertised' },
        context(),
      ),
    ).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
    expect(await db.aiProviderConfig.count()).toBe(0);
    expect(
      (
        await db.aiProviderOnboardingSession.findUniqueOrThrow({
          where: { id: session.onboardingId },
        })
      ).consumedAt,
    ).toBeNull();
    const created = await providers.commitProviderOnboarding(body, context());
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.error.code);
    expect(created.data).toMatchObject({ name: 'Test Provider', defaultModel: 'model-alpha' });
    expect(JSON.stringify(created)).not.toContain(secret);
    // The client DTO carries only the opaque SecretVault handle (documented in
    // AIProviderConfigClientDTOSchema), never the plaintext credential.
    expect(created.data.credentialRef).toBe(session.credentialRef);
    expect(created.data.credentialRef).toMatch(/^credential_/);
    expect(await db.aiProviderConfig.count()).toBe(1);
    expect(
      (
        await db.aiProviderOnboardingSession.findUniqueOrThrow({
          where: { id: session.onboardingId },
        })
      ).consumedAt,
    ).not.toBeNull();
    expect(await providers.commitProviderOnboarding(body, context())).toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND' },
    });
    const stored = await db.aiProviderSecret.findUniqueOrThrow({
      where: { id: session.credentialRef },
    });
    expect(stored.encryptedValue).not.toContain(secret);
    expect(stored.expiresAt).toBeNull();
    expect(await providers.listProviders(context(foreign))).toMatchObject({ ok: true, data: [] });
  });

  it('rotates credentials atomically without duplicate Providers, revokes the old key and scopes refresh to the owner', async () => {
    const session = await verifiedSession();
    const providers = instance.providerManagement;
    const created = await providers.commitProviderOnboarding(
      {
        onboardingId: session.onboardingId,
        name: 'Stable identity',
        defaultModelId: 'model-alpha',
        isDefault: true,
      },
      context(),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.error.code);
    const providerId = created.data.id;
    const replacement = await verifiedSession(replacementSecret, providerId);
    const body = { onboardingId: replacement.onboardingId, defaultModelId: 'model-beta' };
    const replace = (identity = owner) =>
      providers.commitProviderReplacement(providerId, body, context(identity));
    expect(await replace(foreign)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    const result = await replace();
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.code);
    expect(result.data).toMatchObject({
      id: providerId,
      name: 'Stable identity',
      defaultModel: 'model-beta',
      isDefault: true,
    });
    for (const value of [secret, replacementSecret])
      expect(JSON.stringify(result)).not.toContain(value);
    expect(result.data.credentialRef).toBe(replacement.credentialRef);
    expect(result.data.credentialRef).not.toBe(session.credentialRef);
    const db = await getPrisma();
    expect(await db.aiProviderConfig.count()).toBe(1);
    expect(
      (await db.aiProviderSecret.findUniqueOrThrow({ where: { id: session.credentialRef } }))
        .revokedAt,
    ).not.toBeNull();
    await expect(
      repositories.providerSecretVault.resolve({
        identityId: owner,
        credentialRef: session.credentialRef,
      }),
    ).rejects.toThrow('unavailable');
    expect(await replace()).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    const catalog = vi
      .spyOn(OpenAICompatibleModelCatalogGateway.prototype, 'listModels')
      .mockImplementation(async (input) => {
        expect(input.apiKey).toBe(replacementSecret);
        return [
          { id: 'model-alpha', name: 'Alpha' },
          { id: 'model-beta', name: 'Beta' },
        ];
      });
    expect(await providers.refreshProviderModels(providerId, context())).toMatchObject({
      ok: true,
    });
    expect(await providers.refreshProviderModels(providerId, context(foreign))).toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND' },
    });
    expect(catalog).toHaveBeenCalledTimes(1);
    const reloaded = createAIPrismaRepositories(db);
    expect(
      await reloaded.providerConfigRepository.findByIdForIdentity(owner, providerId),
    ).toMatchObject({ defaultModel: 'model-beta', name: 'Stable identity' });
  });
});
