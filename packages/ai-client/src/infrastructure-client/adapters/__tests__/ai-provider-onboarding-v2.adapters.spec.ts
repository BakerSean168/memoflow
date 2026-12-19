import { describe, expect, it, vi } from 'vitest';
import { ok } from '@memoflow/transport-contracts/result';
import type { IResultHttpClient } from '@memoflow/http-client';
import { AIProviderConfigHttpAdapter } from '../http/ai-provider-config-http.adapter';

const probe = { catalogId: 'openai' as const, apiKey: 'sk-test' };
const modelTest = {
  onboardingId: 'onboarding-1234567890',
  modelId: 'gpt-5-mini',
};
const commit = {
  onboardingId: 'onboarding-1234567890',
  name: 'OpenAI',
  defaultModelId: 'gpt-5-mini',
  isDefault: true,
};

const replacementProbe = {
  catalogId: 'custom' as const,
  baseUrl: 'https://provider.example/v1',
  apiKey: 'sk-replacement',
};
const replacementCommit = {
  onboardingId: 'onboarding-replacement-1234567890',
  defaultModelId: 'replacement-model',
};

function httpClient() {
  return {
    get: vi.fn(async () => ok([])),
    post: vi.fn(async () => ok({})),
    put: vi.fn(async () => ok({})),
    patch: vi.fn(async () => ok({})),
    delete: vi.fn(async () => ok(undefined)),
    stream: vi.fn(),
  } as unknown as IResultHttpClient;
}

describe('AI Provider onboarding V2 client adapters', () => {
  it('routes HTTP onboarding calls through the canonical V2 resource paths', async () => {
    const client = httpClient();
    const adapter = new AIProviderConfigHttpAdapter(client);

    await adapter.getProviderCatalog();
    await adapter.probeProviderConnection(probe);
    await adapter.testProviderOnboardingModel(modelTest);
    await adapter.commitProviderOnboarding(commit);
    await adapter.probeProviderReplacement('provider-1', replacementProbe);
    await adapter.commitProviderReplacement('provider-1', replacementCommit);

    expect(client.get).toHaveBeenCalledWith('/ai/provider-catalog');
    expect(client.post).toHaveBeenNthCalledWith(1, '/ai/provider-connections/probe', probe);
    expect(client.post).toHaveBeenNthCalledWith(
      2,
      '/ai/provider-connections/test-model',
      modelTest,
    );
    expect(client.post).toHaveBeenNthCalledWith(3, '/ai/providers', commit);
    expect(client.post).toHaveBeenNthCalledWith(
      4,
      '/ai/providers/provider-1/replacement/probe',
      replacementProbe,
    );
    expect(client.post).toHaveBeenNthCalledWith(
      5,
      '/ai/providers/provider-1/replacement/commit',
      replacementCommit,
    );
  });
});
