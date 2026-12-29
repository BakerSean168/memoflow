import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAIModuleForTests } from '../../testing';

const ROOT = resolve(__dirname, '../../../../../');
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8');

const CAPABILITY_METHODS = {
  providerManagement: [
    'getCapabilities',
    'getProviderCatalog',
    'probeProviderConnection',
    'testProviderOnboardingModel',
    'commitProviderOnboarding',
    'probeProviderReplacement',
    'commitProviderReplacement',
    'updateProvider',
    'deleteProvider',
    'getProvider',
    'listProviders',
    'testConnection',
    'setDefaultProvider',
    'refreshProviderModels',
  ],
  evaluationOperations: ['queryAnalytics', 'getEvaluationOverview'],
} as const;

function between(source: string, start: string, end: string): string {
  const startAt = source.indexOf(start);
  const endAt = source.indexOf(end, startAt + start.length);
  expect(startAt, `missing source marker: ${start}`).toBeGreaterThanOrEqual(0);
  expect(endAt, `missing source marker: ${end}`).toBeGreaterThan(startAt);
  return source.slice(startAt, endAt);
}

describe('AI application capability boundaries', () => {
  it('reports the BYOA runtime mode in the provider capability result', async () => {
    const instance = createAIModuleForTests();
    const capabilities = await instance.providerManagement.getCapabilities();
    expect(JSON.stringify(capabilities)).toContain('"runtimeMode":"byoa"');
    expect(JSON.stringify(capabilities)).not.toContain('mastra');
  });

  it('publishes the exact proven consumer-to-capability inventory and no broad facade', () => {
    const instance = createAIModuleForTests();

    for (const [capability, methods] of Object.entries(CAPABILITY_METHODS)) {
      expect(Object.keys(instance[capability as keyof typeof CAPABILITY_METHODS])).toEqual(methods);
    }
    expect(instance).not.toHaveProperty('api');
    expect(instance).not.toHaveProperty('knowledge');
    expect(instance.services).not.toHaveProperty('knowledgeIndexServices');
  });

  it('keeps API and Desktop composition separate from business IPC', () => {
    const moduleSource = read('packages/ai/src/server/infrastructure/ai.module.ts');
    const apiComposition = read('apps/api/src/server.ts');
    const desktopComposition = read('apps/desktop/src/main/runtime/compose-ai.ts');
    const desktopServiceComposition = read('apps/desktop/src/main/runtime/compose-ai-service.ts');

    for (const capability of Object.keys(CAPABILITY_METHODS)) {
      expect(moduleSource).toContain(`readonly ${capability}:`);
    }
    expect(JSON.parse(read('packages/ai/package.json')).exports).not.toHaveProperty(['./api']);
    expect(apiComposition).not.toMatch(/createAIModule|createAIApiModule|composeAI/);
    // #1969 lazy init: the eager composition defers the business module behind a
    // lazy resource that dynamically imports the service composer; the business
    // module construction itself moved to compose-ai-service.ts. Desktop still
    // owns the business composition separately from the API and business IPC.
    expect(desktopComposition).toContain('createLazyResource<LoadedAIService>');
    expect(desktopComposition).toContain("await import('./compose-ai-service')");
    expect(desktopServiceComposition).toContain('const instance = createAIBusinessModule({');
    expect(desktopComposition).toContain('const module = createAIElectronModule({');
  });

  it('locks Electron handlers to the matching capability owner', () => {
    const electron = [
      read('packages/ai/src/electron/handlers/analytics.ts'),
      read('packages/ai/src/electron/index.ts'),
    ].join('\n');
    expect(electron).not.toMatch(/providerManagement|assistantConversation|localAgentRuntime/);
    const operations = between(
      electron,
      '// -- Evaluation & Operations --',
      'await aiModule.start();',
    );

    expect(operations).toContain('evaluationOperations.');
    expect(operations).not.toMatch(
      /providerManagement\.|assistantConversation\.|knowledge\.|providerSecretVault|providerConfigRepository/,
    );
    expect(electron).not.toMatch(/aiModule\.api\.|AIApplicationPort/);
  });

  it('keeps the application capability module independent of transport and infrastructure', () => {
    const capabilities = read('packages/ai/src/server/application/ai.application.capabilities.ts');

    expect(capabilities).toMatch(/from ['"]@memoflow\/transport-contracts['"]/);
    // Contract-layer packages (@memoflow/transport-contracts and @memoflow/*-contracts,
    // e.g. transport-contracts — the canonical home of the Result contract) are
    // contract definitions, not transport implementations, so they are exempt
    // from the specifier ban below. Real transport/infrastructure stays banned:
    // implementation-layer specifiers and the HTTP/IPC client packages.
    expect(capabilities).not.toMatch(
      /from ['"](?!@memoflow\/[a-z0-9-]*contracts(?:\/|['"]))[^'"]*(?:infrastructure|transport|api|electron)/,
    );
    expect(capabilities).not.toMatch(/from ['"]@memoflow\/(?:http-client|ipc-client)(?:\/|['"])/);
    expect(read('packages/ai/src/server/application/index.ts')).not.toContain(
      'ai.application.port',
    );
    expect(read('packages/ai/src/server/infrastructure/index.ts')).not.toContain(
      'AIApplicationPort',
    );
  });
});
