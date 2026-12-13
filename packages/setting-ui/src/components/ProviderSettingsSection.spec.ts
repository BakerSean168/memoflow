import { nextTick, ref } from 'vue';
import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AIProviderConfigClientDTOSchema,
  type ProbeAIProviderConnectionRes,
} from '@memoflow/ai-contracts';
import { productionLocaleMessages } from '@setting-ui-test-host/locales/production-messages';

const provider = AIProviderConfigClientDTOSchema.parse({
  id: '11111111-1111-4111-8111-111111111111',
  identityId: '33333333-3333-4333-8333-333333333333',
  name: 'Saved service',
  providerDefinitionId: 'custom',
  baseUrl: 'https://api.example.com/v1',
  credentialRef: 'opaque-host-secret',
  defaultModel: 'model-1',
  isActive: true,
  isDefault: false,
  priority: 1,
  version: 1,
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
});

const probeResult: ProbeAIProviderConnectionRes = {
  onboardingId: 'single-use-onboarding-handle',
  expiresAt: Date.now() + 60000,
  catalogId: 'custom',
  baseUrl: 'https://other.example.com/v1',
  credential: { status: 'valid' },
  discovery: { status: 'available', source: 'provider_api' },
  models: [{ id: 'model-1', name: 'Model One' }],
  warnings: [],
};

const facade = vi.hoisted(() => ({
  providers: null as unknown,
  loadProviders: vi.fn(async () => {}),
  loadProviderCatalog: vi.fn(async () => [
    {
      id: 'custom',
      name: 'Custom OpenAI-compatible',
      description: 'OpenAI-compatible endpoint',
      icon: 'custom',
      protocol: 'openai_compatible',
      defaultBaseUrl: '',
      baseUrlEditable: true,
      authKind: 'bearer_api_key',
      recommendedModelIds: ['model-1'],
      capabilities: { supportsModelList: true, manualModelFallback: true },
    },
  ]),
  probeProviderConnection: vi.fn(async () => probeResult),
  probeProviderReplacement: vi.fn(async () => probeResult),
  testProviderOnboardingModel: vi.fn(async () => ({ ok: true, modelId: 'manual', latencyMs: 1 })),
  commitProviderOnboarding: vi.fn(async () => {}),
  commitProviderReplacement: vi.fn(async () => {}),
  updateProvider: vi.fn(async () => {}),
  setDefaultProvider: vi.fn(async () => {}),
  refreshProviderModels: vi.fn(async () => ({ models: [] })),
  deleteProvider: vi.fn(async () => {}),
}));
facade.providers = ref([provider]);

vi.mock('../setting-ui-host', () => ({
  settingUiHost: { useAiFacade: () => facade },
}));
vi.mock('vue-sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import ProviderSettingsSection from './ProviderSettingsSection.vue';

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  facade.providers = ref([provider]);
  vi.clearAllMocks();
});

async function settle(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await nextTick();
}

function element(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
}

async function setInput(id: string, value: string): Promise<void> {
  const input = element(id) as HTMLInputElement;
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
}

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function openDialog(action: string): Promise<void> {
  const wrapper = mount(ProviderSettingsSection, {
    attachTo: document.body,
    global: {
      plugins: [createI18n({ legacy: false, locale: 'en-US', messages: productionLocaleMessages })],
    },
  });
  cleanups.push(() => wrapper.unmount());
  await settle();
  element(`ai-provider-config-${action}`)!.click();
  await settle();
}

async function openEdit() {
  await openDialog(`edit-${provider.id}`);
}

async function verifyConnection() {
  await setInput('ai-provider-config-base-url', probeResult.baseUrl);
  await setInput('ai-provider-config-api-key', 'sk-test');
  element('ai-provider-config-verify')!.click();
  await settle();
}

function saveDisabled() {
  return (element('ai-provider-config-save') as HTMLButtonElement).disabled;
}

describe('ProviderSettingsSection onboarding', () => {
  it('does not turn a rename into a default change when the provider list refreshes', async () => {
    const providers = ref([{ ...provider, isDefault: true }]);
    facade.providers = providers;
    await openEdit();
    providers.value = [{ ...provider, isDefault: false }];
    await setInput('ai-provider-config-name', 'Renamed');
    element('ai-provider-config-save')!.click();
    await settle();
    expect(facade.updateProvider).toHaveBeenCalledWith(provider.id, { name: 'Renamed' });
  });

  it('does not apply delayed creation defaults to a later edit', async () => {
    const catalog = await facade.loadProviderCatalog();
    const flight = pending<typeof catalog>();
    facade.loadProviderCatalog.mockReturnValueOnce(flight.promise);
    await openDialog('add');
    element('ai-provider-config-cancel')!.click();
    await settle();
    element(`ai-provider-config-edit-${provider.id}`)!.click();
    await settle();
    flight.resolve(catalog);
    await settle();
    expect((element('ai-provider-config-base-url') as HTMLInputElement).value).toBe(
      provider.baseUrl,
    );
  });

  it('discards an obsolete probe even when its key was changed back', async () => {
    const flight = pending<ProbeAIProviderConnectionRes>();
    facade.probeProviderReplacement.mockReturnValueOnce(flight.promise);
    await openEdit();
    await verifyConnection();
    await setInput('ai-provider-config-api-key', 'new-key');
    await setInput('ai-provider-config-api-key', 'sk-test');
    flight.resolve(probeResult);
    await settle();
    expect(element('ai-provider-config-verified')).toBeNull();
    expect(saveDisabled()).toBe(true);
    await verifyConnection();
    expect(saveDisabled()).toBe(false);
    await setInput('ai-provider-config-api-key', 'different-key');
    expect(element('ai-provider-config-verified')).toBeNull();
    expect(saveDisabled()).toBe(true);
  });

  it.each([{ catalogId: 'openai' as const }, { baseUrl: provider.baseUrl }])(
    'does not bind a mismatched response %o',
    async (override) => {
      facade.probeProviderReplacement.mockResolvedValueOnce({ ...probeResult, ...override });
      await openEdit();
      await verifyConnection();
      expect(element('ai-provider-config-verified')).toBeNull();
      expect(saveDisabled()).toBe(true);
    },
  );

  it('does not patch metadata before replacement or replay its consumed session on retry', async () => {
    await openEdit();
    await setInput('ai-provider-config-name', 'Renamed');
    await verifyConnection();
    facade.commitProviderReplacement.mockRejectedValueOnce(new Error('retry replacement'));
    element('ai-provider-config-save')!.click();
    await settle();
    expect(facade.updateProvider).not.toHaveBeenCalled();

    facade.updateProvider.mockRejectedValueOnce(new Error('retry metadata'));
    element('ai-provider-config-save')!.click();
    await settle();
    expect(saveDisabled()).toBe(false);
    expect((element('ai-provider-config-api-key') as HTMLInputElement).value).toBe('');
    element('ai-provider-config-save')!.click();
    await settle();
    expect(facade.commitProviderReplacement).toHaveBeenCalledTimes(2);
    expect(facade.updateProvider).toHaveBeenCalledTimes(2);
  });

  it('requires a successful test of the current manual model before any edit is saved', async () => {
    facade.probeProviderReplacement.mockResolvedValueOnce({
      ...probeResult,
      models: [],
      credential: { status: 'requires_model_test' },
      discovery: { status: 'unsupported', source: 'manual' },
    });
    await openEdit();
    await setInput('ai-provider-config-name', 'Renamed');
    await verifyConnection();
    await setInput('ai-provider-config-manual-model', 'manual');
    expect(saveDisabled()).toBe(true);
    expect(element('ai-provider-config-verified')).toBeNull();
    facade.testProviderOnboardingModel.mockRejectedValueOnce(new Error('test failed'));
    element('ai-provider-config-test-model')!.click();
    await settle();
    expect(element('ai-provider-config-form-error')).not.toBeNull();
    element('ai-provider-config-save')!.click();
    await settle();
    expect(facade.updateProvider).not.toHaveBeenCalled();
    expect(facade.commitProviderReplacement).not.toHaveBeenCalled();

    const flight = pending<Awaited<ReturnType<typeof facade.testProviderOnboardingModel>>>();
    facade.testProviderOnboardingModel.mockReturnValueOnce(flight.promise);
    element('ai-provider-config-test-model')!.click();
    await setInput('ai-provider-config-manual-model', 'other');
    await setInput('ai-provider-config-manual-model', 'manual');
    flight.resolve({ ok: true, modelId: 'manual', latencyMs: 1 });
    await settle();
    expect(saveDisabled()).toBe(true);
    element('ai-provider-config-test-model')!.click();
    await settle();
    expect(facade.testProviderOnboardingModel).toHaveBeenCalledWith({
      onboardingId: probeResult.onboardingId,
      modelId: 'manual',
    });
    expect(saveDisabled()).toBe(false);
    element('ai-provider-config-save')!.click();
    await settle();
    expect(facade.commitProviderReplacement).toHaveBeenCalledWith(provider.id, {
      onboardingId: probeResult.onboardingId,
      defaultModelId: 'manual',
    });
    expect(facade.updateProvider).toHaveBeenCalledWith(provider.id, { name: 'Renamed' });
  });

  it('tests manually entered models even for valid credentials with empty discovery', async () => {
    facade.probeProviderConnection.mockResolvedValueOnce({
      ...probeResult,
      models: [],
      discovery: { status: 'empty', source: 'provider_api' },
    });
    await openDialog('add');
    await setInput('ai-provider-config-name', 'Gateway');
    await verifyConnection();
    await setInput('ai-provider-config-manual-model', ' manual ');
    expect(saveDisabled()).toBe(true);
    element('ai-provider-config-test-model')!.click();
    await settle();
    expect(saveDisabled()).toBe(false);
    await setInput('ai-provider-config-manual-model', 'another');
    expect(saveDisabled()).toBe(true);
    await setInput('ai-provider-config-manual-model', 'manual');
    element('ai-provider-config-test-model')!.click();
    await settle();
    element('ai-provider-config-save')!.click();
    await settle();
    expect(facade.commitProviderOnboarding).toHaveBeenCalledWith({
      onboardingId: probeResult.onboardingId,
      name: 'Gateway',
      isDefault: false,
      defaultModelId: 'manual',
    });
  });
});

describe('ProviderSettingsSection edit', () => {
  it('blocks saving a changed Base URL until the connection is probed (audit 07)', async () => {
    await openEdit();
    await setInput('ai-provider-config-base-url', 'https://other.example.com/v1');

    expect(element('ai-provider-config-base-url-needs-probe')).not.toBeNull();
    expect((element('ai-provider-config-save') as HTMLButtonElement).disabled).toBe(true);
    expect(facade.updateProvider).not.toHaveBeenCalled();
    expect(facade.commitProviderReplacement).not.toHaveBeenCalled();
  });

  it('submits name/default edits together with a probed replacement (audit 07)', async () => {
    await openEdit();
    await setInput('ai-provider-config-name', 'Renamed service');
    await setInput('ai-provider-config-base-url', 'https://other.example.com/v1');
    await setInput('ai-provider-config-api-key', 'sk-test');
    element('ai-provider-config-verify')!.click();
    await settle();
    expect(element('ai-provider-config-verified')).not.toBeNull();
    element('ai-provider-config-default-switch')!.click();
    await settle();

    expect((element('ai-provider-config-save') as HTMLButtonElement).disabled).toBe(false);
    element('ai-provider-config-save')!.click();
    await settle();

    expect(facade.updateProvider).toHaveBeenCalledWith(provider.id, {
      name: 'Renamed service',
      isDefault: true,
    });
    expect(facade.commitProviderReplacement).toHaveBeenCalledWith(provider.id, {
      onboardingId: probeResult.onboardingId,
      defaultModelId: 'model-1',
    });
  });

  it('invalidates the probe when the Base URL changes afterwards (audit 07)', async () => {
    await openEdit();
    await setInput('ai-provider-config-base-url', 'https://other.example.com/v1');
    await setInput('ai-provider-config-api-key', 'sk-test');
    element('ai-provider-config-verify')!.click();
    await settle();
    expect(element('ai-provider-config-verified')).not.toBeNull();

    await setInput('ai-provider-config-base-url', 'https://third.example.com/v1');
    expect(element('ai-provider-config-verified')).toBeNull();
    expect((element('ai-provider-config-save') as HTMLButtonElement).disabled).toBe(true);
  });
});
