import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// Test-only seam: the AI feature's native-agent fixture stands in for the real
// transport. Production sources in this package never import the AI scope.
// eslint-disable-next-line @nx/enforce-module-boundaries
import { createNativeAgentFlowFixture, type NativeProbeFailure } from '@memoflow/ai/testing';
// eslint-disable-next-line @nx/enforce-module-boundaries
import { createLocalAgentIpcClient } from '@memoflow/ai-client';
// eslint-disable-next-line @nx/enforce-module-boundaries
import { createAgentRegistryIpcClient } from '@memoflow/ai-client/agent-instance';
import { ref } from 'vue';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentInstanceSchema,
  AgentRegistryCommandSchema,
  AIProviderConfigClientDTOSchema,
  LocalAgentConnectionSchema,
  LocalAgentStatusSchema,
  type AgentInstance,
  type AgentInstanceModelBinding,
  type AIProviderConfigClientDTO,
  type LocalAgentAuthState,
  type LocalAgentConnection,
  type LocalAgentStatus,
  type ProbeAIProviderConnectionRes,
} from '@memoflow/ai-contracts';
import { ok } from '@memoflow/transport-contracts/result';
import {
  AI_LOCAL_AGENT_KEY,
  AI_CLIENT_KEY,
  AI_AGENT_REGISTRY_KEY,
  AI_CONFIGURATION_REVISION_KEY,
  DESKTOP_BRIDGE_KEY,
} from '@setting-ui-test-host/di/keys';
import { installSettingUiHost } from '@setting-ui-test-host/di/setting-ui-host';
import { productionLocaleMessages } from '@setting-ui-test-host/locales/production-messages';

function nativeAgentClients(flow: ReturnType<typeof createNativeAgentFlowFixture>) {
  const ipc = flow.ipc as unknown as Parameters<typeof createLocalAgentIpcClient>[0];
  return {
    local: createLocalAgentIpcClient(ipc),
    registryClient: createAgentRegistryIpcClient(ipc),
  };
}

const confirmMock = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@memoflow/ui-vue-shadcn', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@memoflow/ui-vue-shadcn')>()),
  useConfirm: confirmMock,
}));

import AIMemorySettings from './AIMemorySettings.vue';
import AISettings from './AISettings.vue';
import { parseAgentImport } from './import-agent-instance';
import { SERVER_STATE_IDENTITY_SCOPE_KEY } from '@setting-ui-test-host/platform/server-state';

const wrappers: VueWrapper[] = [];
beforeEach(() => {
  confirmMock.mockReset();
  confirmMock.mockResolvedValue(true);
});
afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
  localStorage.clear();
});
function provider(id = '11111111-1111-4111-8111-111111111111', name = 'Saved service') {
  return AIProviderConfigClientDTOSchema.parse({
    id,
    identityId: '33333333-3333-4333-8333-333333333333',
    name,
    providerDefinitionId: 'openai',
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
}
function instance(id: string, driver: AgentInstance['driver'] = 'codex') {
  return AgentInstanceSchema.parse({
    instanceId: id,
    driver,
    name: driver === 'claude' ? 'Claude Code' : driver === 'codex' ? 'Codex' : driver,
    accentColor: '#6469da',
    enabled: true,
    revision: 0,
    createdAt: 0,
    updatedAt: 0,
  });
}
function probeResult(): ProbeAIProviderConnectionRes {
  return {
    onboardingId: 'single-use-onboarding-handle',
    expiresAt: Date.now() + 60000,
    catalogId: 'custom',
    baseUrl: 'https://llm.example.com/v1',
    credential: { status: 'valid' },
    discovery: { status: 'available', source: 'provider_api' },
    models: [
      { id: 'model-1', name: 'Model One' },
      { id: 'model-2', name: 'Model Two' },
    ],
    warnings: [],
  };
}
function catalogEntry(
  id: 'openai' | 'custom',
  overrides: { name?: string; defaultBaseUrl?: string; baseUrlEditable?: boolean } = {},
) {
  return {
    id,
    name: overrides.name ?? (id === 'custom' ? 'Custom OpenAI-compatible' : 'OpenAI'),
    description: 'OpenAI-compatible endpoint',
    icon: id,
    protocol: 'openai_compatible' as const,
    defaultBaseUrl:
      overrides.defaultBaseUrl ?? (id === 'custom' ? '' : 'https://api.openai.com/v1'),
    baseUrlEditable: overrides.baseUrlEditable ?? id === 'custom',
    authKind: 'bearer_api_key' as const,
    recommendedModelIds: ['model-1'],
    capabilities: { supportsModelList: true, manualModelFallback: true },
  };
}
async function setup(
  options: {
    native?: boolean;
    bound?: boolean;
    extra?: boolean;
    noRegistry?: boolean;
    dom?: boolean;
    configured?: Array<AgentInstance['driver']>;
    codexPath?: string;
    managedSupported?: boolean;
    identityScope?: () => string;
  } = {},
) {
  let instances: AgentInstance[] = [instance('codex')];
  if (options.native)
    instances.push(
      ...(['claude', 'pi', 'dsh', 'antigravity'] as const).map((driver) =>
        instance(driver, driver),
      ),
    );
  if (options.extra)
    instances.push({ ...instance('codex-other'), name: 'Other Agent', revision: 1 });
  let providers: AIProviderConfigClientDTO[] = options.bound ? [provider()] : [];
  let bindings: AgentInstanceModelBinding[] = options.bound
    ? [
        {
          instanceId: 'codex',
          connectionId: '11111111-1111-4111-8111-111111111111',
          modelId: 'model-1',
        },
      ]
    : [];
  let native: LocalAgentConnection[] = [];
  for (const driver of options.configured ?? []) {
    const item = instances.find((entry) => entry.instanceId === driver);
    if (!item) continue;
    item.legacyConnectionId = `native-${driver}`;
    native.push(
      LocalAgentConnectionSchema.parse({
        id: item.legacyConnectionId,
        driver,
        instanceSlug: driver,
        name: item.name,
        executablePath:
          driver === 'antigravity'
            ? 'C:\\opt\\agy-server\\agy_acp_server.exe'
            : driver === 'codex'
              ? (options.codexPath ?? driver)
              : driver,
        enabled: true,
        writeScopes: [],
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
      }),
    );
  }
  const epoch = ref(0);
  const client = {
    listProviders: vi.fn(async () => ok([...providers])),
    getProviderCatalog: vi.fn(async () => ok([])),
    updateProvider: vi.fn(async () => ok(provider())),
    deleteProvider: vi.fn(async () => ok(undefined)),
    setDefaultProvider: vi.fn(async () => ok(undefined)),
    testProvider: vi.fn(async () => ok({ ok: true })),
    probeProviderConnection: vi.fn(async () => ok(probeResult())),
    probeProviderReplacement: vi.fn(async () => ok(probeResult())),
    testProviderOnboardingModel: vi.fn(async () =>
      ok({ ok: true, modelId: 'manual-model', latencyMs: 1 }),
    ),
    commitProviderOnboarding: vi.fn(async () => {
      const next = provider('22222222-2222-4222-8222-222222222222');
      providers.push(next);
      return ok(next);
    }),
    commitProviderReplacement: vi.fn(async () => {
      providers = providers.map((item) => ({ ...item, version: item.version + 1 }));
      return ok(providers[0]);
    }),
    refreshProviderModels: vi.fn(async () =>
      ok({
        providerId: '11111111-1111-4111-8111-111111111111',
        models: [
          { id: 'model-1', name: 'Model One' },
          { id: 'model-2', name: 'Model Two' },
        ],
        fetchedAt: Date.now(),
      }),
    ),
  };
  const localClient = {
    readAcpCatalog: vi.fn(async () => ({
      target: 'windows-aarch64',
      revision: 'a'.repeat(40),
      entries: [
        {
          driver: 'gemini',
          label: 'Gemini CLI',
          version: '0.72.0',
          status: 'package-only',
          manualSetup: true,
          managedInstall: false,
        },
        {
          driver: 'goose',
          label: 'Goose',
          version: '1.61.1',
          status: 'unsupported',
          manualSetup: false,
          managedInstall: false,
        },
      ],
    })),
    listConnections: vi.fn(async () => [...native]),
    saveConnection: vi.fn(),
    probeDefaultDriver: vi.fn(async (): Promise<LocalAgentStatus> => ({
      status: 'not_installed',
      message: 'Not installed',
    })),
    cachedCatalogConnection: vi.fn(async (): Promise<LocalAgentStatus | null> => null),
    probeConnection: vi.fn(async (): Promise<LocalAgentStatus> => ({
      status: 'ready',
      models: [{ id: 'native-model', name: 'Native Model' }],
      version: '1.0',
    })),
    startLogin: vi.fn(async (): Promise<LocalAgentAuthState> => ({
      phase: 'waiting',
      flowId: 'flow-1',
      authorizationUrl:
        'https://accounts.google.com/o/oauth2/v2/auth?client_id=fixture&redirect_uri=http%3A%2F%2F127.0.0.1%3A43179%2F&response_type=code&state=state-1',
      expiresAt: Date.now() + 300_000,
      failure: null,
    })),
    loginStatus: vi.fn(async (): Promise<LocalAgentAuthState> => ({
      phase: 'idle',
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      failure: null,
    })),
    cancelLogin: vi.fn(async (): Promise<LocalAgentAuthState> => ({
      phase: 'cancelled',
      flowId: 'flow-1',
      authorizationUrl: null,
      expiresAt: null,
      failure: null,
    })),
    completeLogin: vi.fn(),
    signOut: vi.fn(async (): Promise<LocalAgentAuthState> => ({
      phase: 'idle',
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      failure: null,
    })),
  };
  const bridge = { invoke: vi.fn(async (_channel?: string, _payload?: unknown) => ({ ok: true })) };
  const managedStatus = vi.fn(async (_channel?: string, _payload?: unknown): Promise<unknown> =>
    ok({ stage: 'idle', supported: options.managedSupported ?? true }),
  );
  const registry = {
    list: vi.fn(async () => ({ instances: [...instances], bindings: [...bindings] })),
    execute: vi.fn(async (raw: unknown) => {
      const command = AgentRegistryCommandSchema.parse(raw);
      if (command.action === 'list') return { instances: [...instances], bindings: [...bindings] };
      if (command.action === 'conversation_selection') return null;
      if (command.action === 'create') {
        if (instances.some((item) => item.instanceId === command.instance.instanceId))
          throw new Error('CONFLICT');
        const saved = AgentInstanceSchema.parse({
          ...command.instance,
          revision: 1,
          createdAt: 1,
          updatedAt: 1,
        });
        saved.legacyConnectionId = `native-${saved.instanceId}`;
        instances.push(saved);
        native.push(
          LocalAgentConnectionSchema.parse({
            id: saved.legacyConnectionId,
            driver: saved.driver,
            instanceSlug: saved.instanceId,
            name: saved.name,
            executablePath: saved.nativeConfig?.executablePath ?? saved.driver,
            homePath: saved.nativeConfig?.homePath,
            customModels: saved.nativeConfig?.customModels,
            enabled: saved.enabled,
            writeScopes: saved.nativeConfig?.writeScopes ?? [],
            revision: 1,
            createdAt: 1,
            updatedAt: 1,
          }),
        );
        return saved;
      }
      const old = instances.find((item) => item.instanceId === command.instanceId);
      if (!old || old.revision !== command.expectedRevision) throw new Error('CONFLICT');
      if (command.action === 'remove') {
        instances = instances.filter((item) => item.instanceId !== command.instanceId);
        bindings = bindings.filter((item) => item.instanceId !== command.instanceId);
        native = native.filter((item) => item.id !== old.legacyConnectionId);
        return null;
      }
      const next = AgentInstanceSchema.parse({
        ...old,
        ...(command.action === 'update' ? command.patch : {}),
        revision: old.revision + 1,
      });
      next.legacyConnectionId ??= `native-${next.instanceId}`;
      const record = LocalAgentConnectionSchema.parse({
        id: next.legacyConnectionId,
        driver: next.driver,
        instanceSlug: next.instanceId,
        name: next.name,
        executablePath: next.nativeConfig?.executablePath ?? next.driver,
        homePath: next.nativeConfig?.homePath,
        customModels: next.nativeConfig?.customModels,
        enabled: next.enabled,
        writeScopes: next.nativeConfig?.writeScopes ?? [],
        revision: next.revision,
        createdAt: 1,
        updatedAt: 1,
      });
      native = [...native.filter((item) => item.id !== record.id), record];
      instances = instances.map((item) => (item.instanceId === command.instanceId ? next : item));
      if (command.action === 'bind')
        bindings = [
          ...bindings.filter(
            (item) =>
              item.instanceId !== command.instanceId || item.connectionId !== command.connectionId,
          ),
          {
            instanceId: command.instanceId,
            connectionId: command.connectionId,
            modelId: command.modelId,
          },
        ];
      if (command.action === 'unbind')
        bindings = bindings.filter(
          (item) =>
            item.instanceId !== command.instanceId || item.connectionId !== command.connectionId,
        );
      return next;
    }),
  };
  const wrapper = mount(AISettings, {
    attachTo: options.dom ? document.body : undefined,
    global: {
      stubs: { teleport: !options.dom, DialogContent: { template: '<div><slot /></div>' } },
      plugins: [createI18n({ legacy: false, locale: 'en-US', messages: productionLocaleMessages })],
      provide: {
        [AI_CLIENT_KEY as symbol]: client,
        [AI_CONFIGURATION_REVISION_KEY as symbol]: epoch,
        [SERVER_STATE_IDENTITY_SCOPE_KEY as symbol]:
          options.identityScope ?? (() => 'desktop-profile-a'),
        ...(options.native ? { [AI_LOCAL_AGENT_KEY as symbol]: localClient } : {}),
        ...(!options.noRegistry ? { [AI_AGENT_REGISTRY_KEY as symbol]: registry } : {}),
        [DESKTOP_BRIDGE_KEY as symbol]: {
          invoke: (channel: string, payload?: unknown) =>
            channel.startsWith('providerMaintenance:') &&
            (payload as { action?: string } | undefined)?.action === 'status'
              ? managedStatus(channel, payload)
              : bridge.invoke(channel, payload),
        },
      },
    },
  });
  wrappers.push(wrapper);
  await flushPromises();
  await flushPromises();
  return { wrapper, client, registry, localClient, epoch, bridge, managedStatus };
}
async function openIdentity(wrapper: VueWrapper, driver = 'codex') {
  await wrapper.get('[data-testid="ai-provider-add"]').trigger('click');
  await vi.dynamicImportSettled();
  await flushPromises();
  await wrapper.get(`[data-testid="ai-provider-catalog-${driver}"]`).trigger('click');
  await wrapper.get('[data-testid="ai-instance-continue"]').trigger('click');
  await flushPromises();
}
describe('memory grants', () => {
  afterEach(() => installSettingUiHost());

  async function openGrants(access: 'read' | 'read_write') {
    const agent = instance('work');
    const binding = {
      bindingId: '11111111-1111-4111-8111-111111111111',
      bindingVersion: 3,
      sourceId: 'svc.memory',
      displayName: 'Team notes',
      agentInstanceId: agent.instanceId,
      state: 'active' as const,
      access,
      defaultWrite: access === 'read_write',
    };
    const bind = vi.fn(async () => ({ status: 'ok' as const, value: binding }));
    installSettingUiHost({
      select: vi.fn(),
      revoke: vi.fn(),
      bind,
      discover: async () => ({
        status: 'ok',
        value: {
          bindings: [binding],
          sources: [
            {
              sourceId: binding.sourceId,
              displayName: 'Notes',
              kind: 'external',
              contractVersion: 1,
              capabilities: { search: true, remember: true },
            },
          ],
        },
      }),
    });
    const wrapper = mount(AIMemorySettings, {
      props: { agent },
      global: {
        plugins: [
          createI18n({ legacy: false, locale: 'en-US', messages: productionLocaleMessages }),
        ],
      },
    });
    wrappers.push(wrapper);
    await wrapper.get('button[aria-expanded]').trigger('click');
    await flushPromises();
    return { wrapper, bind, binding };
  }

  it('requires a fresh selection to upgrade a read-only grant', async () => {
    const { wrapper, bind } = await openGrants('read');
    expect(wrapper.get('li').text()).toContain('Team notes');
    expect(wrapper.text()).not.toContain('Edit grant');
    expect(wrapper.find('[role="checkbox"]').exists()).toBe(false);
    expect(bind).not.toHaveBeenCalled();
  });

  it('lets the user drop write access and clear the default target together', async () => {
    const { wrapper, bind, binding } = await openGrants('read_write');
    const button = (text: string) => {
      const match = wrapper.findAll('button').find((entry) => entry.text() === text);
      if (!match) throw new Error(`Missing button: ${text}`);
      return match;
    };
    await button('Edit grant').trigger('click');
    expect(wrapper.findAll('[role="checkbox"]')).toHaveLength(2);
    await wrapper.get('[role="checkbox"]').trigger('click');
    expect(wrapper.findAll('[role="checkbox"]')).toHaveLength(1);
    await button('Authorize').trigger('click');
    expect(bind).toHaveBeenCalledWith(
      {
        agentInstanceId: binding.agentInstanceId,
        sourceId: binding.sourceId,
        input: {
          kind: 'existing',
          bindingId: binding.bindingId,
          bindingVersion: binding.bindingVersion,
        },
        access: 'read',
        defaultWrite: false,
      },
      expect.any(AbortSignal),
    );
  });
});

describe('T3-style Agent settings and native instance configuration', () => {
  it('shows a real default Agent with a single list enable switch and no vendor catalogue', async () => {
    const { wrapper, client, localClient } = await setup();
    expect(wrapper.findAll('[role="listitem"]')).toHaveLength(1);
    expect(wrapper.find('[data-testid="ai-provider-toggle-codex"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="ai-provider-detail-toggle"]').exists()).toBe(false);
    expect(client.getProviderCatalog).not.toHaveBeenCalled();
    expect(localClient.listConnections).not.toHaveBeenCalled();
    expect(wrapper.text()).not.toMatch(/OpenRouter|DeepSeek|Gemini/);
  });
  it.each(['closed view', 'changed Profile', 'changed selection', 'changed revision'])(
    'drops a pending Provider deletion after a %s',
    async (change) => {
      const owner = ref('desktop-profile-a');
      const { wrapper, registry } = await setup({
        extra: true,
        native: true,
        identityScope: () => owner.value,
      });
      await wrapper.get('[data-testid="ai-provider-select-agent:codex-other"]').trigger('click');
      let confirm!: (value: boolean) => void;
      confirmMock.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            confirm = resolve;
          }),
      );
      await wrapper.get('[data-testid="ai-agent-delete"]').trigger('click');
      expect(confirmMock).toHaveBeenCalledTimes(1);
      if (change === 'closed view') {
        wrappers.splice(wrappers.indexOf(wrapper), 1);
        wrapper.unmount();
      }
      if (change === 'changed Profile') owner.value = 'desktop-profile-b';
      if (change === 'changed selection')
        await wrapper.get('[data-testid="ai-provider-select-agent:codex"]').trigger('click');
      if (change === 'changed revision')
        await wrapper.get('[data-testid="ai-provider-toggle-codex-other"]').trigger('click');
      await flushPromises();
      confirm(true);
      await flushPromises();
      expect(registry.execute).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: 'remove' }),
      );
    },
  );
  it('confirms before deleting a preset just like a named instance', async () => {
    const { wrapper, registry } = await setup({ extra: true });
    expect(wrapper.find('[data-testid="ai-agent-delete"]').exists()).toBe(false);
    await wrapper.get('[data-testid="ai-provider-toggle-codex"]').trigger('click');
    await flushPromises();
    const remove = wrapper.get('header [data-testid="ai-agent-delete"]');
    expect(wrapper.find('[data-testid="ai-agent-reset"]').exists()).toBe(false);
    confirmMock.mockResolvedValueOnce(false);
    await remove.trigger('click');
    await flushPromises();
    expect(registry.execute).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: 'remove' }),
    );
    await remove.trigger('click');
    await flushPromises();
    expect(registry.execute).toHaveBeenCalledWith({
      action: 'remove',
      instanceId: 'codex',
      expectedRevision: 1,
    });
    expect(wrapper.find('[data-testid="ai-provider-select-agent:codex"]').exists()).toBe(false);
    registry.execute.mockClear();
    await wrapper.get('[data-testid="ai-provider-select-agent:codex-other"]').trigger('click');
    expect(wrapper.find('header [data-testid="ai-agent-delete"]').exists()).toBe(true);
    expect(wrapper.find('footer [data-testid="ai-agent-delete"]').exists()).toBe(false);
    confirmMock.mockResolvedValueOnce(false);
    await wrapper.get('[data-testid="ai-agent-delete"]').trigger('click');
    await flushPromises();
    expect(confirmMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: 'Delete this Provider?',
        description: expect.stringContaining('CLI'),
        variant: 'destructive',
      }),
    );
    expect(registry.execute).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: 'remove' }),
    );
    await wrapper.get('[data-testid="ai-agent-delete"]').trigger('click');
    await flushPromises();
    expect(registry.execute).toHaveBeenCalledWith({
      action: 'remove',
      instanceId: 'codex-other',
      expectedRevision: 1,
    });
    expect(wrapper.find('[data-testid="ai-provider-select-agent:codex"]').exists()).toBe(false);
  });
  it('keeps the instance editor when an auxiliary request fails, and keeps it on refresh failure', async () => {
    const { wrapper, client, registry, localClient } = await setup({ native: true, bound: true });
    client.listProviders.mockRejectedValueOnce(new Error('provider list unavailable'));
    localClient.listConnections.mockRejectedValueOnce(new Error('native unavailable'));
    await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="ai-provider-list"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="ai-native-name"]').element).toHaveProperty('value', 'Codex');
    expect(wrapper.find('[data-testid="ai-provider-error"]').exists()).toBe(true);
    registry.list.mockRejectedValueOnce(new Error('registry unavailable'));
    await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="ai-provider-list"]').exists()).toBe(true);
  });
  it('creates a named native Agent and keeps the selection after recheck without credentials', async () => {
    const { wrapper, registry, client, epoch } = await setup({ native: true });
    await openIdentity(wrapper);
    await wrapper.get('[data-testid="ai-instance-name"]').setValue('Codex Work');
    await wrapper.get('[data-testid="ai-instance-slug"]').setValue('codex-work');
    await wrapper.get('[data-testid="ai-instance-continue"]').trigger('click');
    expect(wrapper.find('[data-testid="ai-instance-executable"]').exists()).toBe(true);
    await wrapper.get('[data-testid="ai-agent-instance-save"]').trigger('click');
    await flushPromises();
    expect(registry.execute).toHaveBeenCalledWith({
      action: 'create',
      instance: expect.objectContaining({
        driver: 'codex',
        instanceId: 'codex-work',
        name: 'Codex Work',
      }),
    });
    expect(
      wrapper.get('[data-testid="ai-provider-select-agent:codex-work"]').attributes('aria-current'),
    ).toBe('true');
    expect(wrapper.get('[data-testid="ai-native-id"]').element).toHaveProperty(
      'value',
      'codex-work',
    );
    expect(client.probeProviderConnection).not.toHaveBeenCalled();
    expect(epoch.value).toBeGreaterThan(0);
    await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="ai-provider-select-agent:codex-work"]').exists()).toBe(true);
  });
  // T3 e25f19e: AddProviderInstanceDialog writes sparse configs; the card
  // can persist usageAccess. Also exercise the driver schemas' inert defaults.
  it.each([
    [
      'codex',
      'codex',
      {
        enabled: true,
        binaryPath: 'codex',
        homePath: '',
        setupMode: 'existing',
        shadowHomePath: '',
        launchArgs: '',
        customModels: [],
      },
    ],
    [
      'claudeAgent',
      'claude',
      {
        enabled: true,
        binaryPath: 'claude',
        homePath: '',
        launchArgs: '',
        customModels: [],
        autoCompactWindow: '',
        idleCompaction: 'default',
      },
    ],
    ['pi', 'pi', { enabled: false, binaryPath: 'pi', launchArgs: '', customModels: [] }],
    [
      'opencode',
      'opencode',
      {
        enabled: false,
        binaryPath: 'opencode',
        serverUrl: '',
        serverPassword: '',
        customModels: [],
      },
    ],
  ] as const)(
    'imports %s settings without carrying T3 usage grants or driver defaults',
    (driver, localDriver, config) => {
      for (const usageAccess of ['allowed', 'denied']) {
        const fragment = { driver, displayName: 'Fixture', enabled: true, usageAccess };
        const sparse =
          driver === 'codex' ? { ...fragment, config: { setupMode: 'existing' } } : fragment;
        for (const input of [sparse, { ...fragment, config }]) {
          expect(parseAgentImport(JSON.stringify(input))).toEqual({
            driver: localDriver,
            name: 'Fixture',
            executablePath: localDriver,
            enabled: false,
            writeScopes: [],
          });
        }
      }
    },
  );
  it('keeps optional imports local to the current desktop without resolving or launching a CLI', () => {
    const fragment = (binaryPath: string, homePath?: string) =>
      JSON.stringify({ driver: 'codex', config: { binaryPath, homePath } });
    const windows = String.raw`C:\Program Files\Fixture\codex.exe`;
    const posix = '/opt/Fixture Agent/bin/codex';
    for (const [platform, executablePath, homePath, other] of [
      ['Windows NT', windows, 'D:/Fixture Agent/Home', posix],
      ['Linux x86_64', posix, '/home/Fixture Agent', windows],
    ] as const) {
      const userAgent = vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(platform);
      try {
        for (const local of ['codex', 'codex-work.1', executablePath]) {
          expect(parseAgentImport(fragment(local, homePath))).toMatchObject({
            executablePath: local,
            homePath,
            enabled: false,
            writeScopes: [],
          });
        }
        for (const invalid of [
          other,
          'https://fixture.invalid/agent',
          'file:///fixture/agent',
          '//fileserver/share/agent',
          '\\\\wsl.localhost\\Ubuntu\\home\\agent',
          '../other-home',
          '$HOME/agent',
          'codex --profile foreign',
          executablePath + ' --profile foreign',
          executablePath + '\n',
        ]) {
          expect(parseAgentImport(fragment(invalid))).toBe('importInvalid');
          expect(parseAgentImport(fragment('codex', invalid))).toBe('importInvalid');
        }
        expect(parseAgentImport(fragment('codex', 'relative'))).toBe('importInvalid');
      } finally {
        userAgent.mockRestore();
      }
    }
  });
  it('does not silently discard nonempty launch, account or remote configuration', () => {
    for (const input of [
      { driver: 'codex', profileId: 'foreign-profile' },
      { driver: 'codex', config: { environment: { VAR: 'test-only' } } },
      { driver: 'codex', config: { sessionId: 'foreign-session' } },
      { providerInstances: { first: { driver: 'pi' }, second: { driver: 'codex' } } },
      { driver: 'codex', config: { shadowHomePath: '/fixture/other' } },
      { driver: 'pi', config: { launchArgs: 'fixture' } },
      { driver: 'pi', config: { customModels: ['fixture'] } },
      { driver: 'claudeAgent', config: { customModels: [{ slug: 'fixture', capabilities: {} }] } },
      { driver: 'codex', config: { customModels: [{ slug: 'one', command: 'ignored' }] } },
      { driver: 'opencode', config: { serverPassword: 'fixture' } },
      { driver: 'opencode', config: { serverUrl: 'https://fixture.invalid' } },
      { driver: 'opencode', usageAccess: 'other' },
    ])
      expect(parseAgentImport(JSON.stringify(input))).toBe('importFields');
  });
  it('imports custom model IDs as disabled drafts and edits and removes them on one instance', async () => {
    const { wrapper, registry, localClient } = await setup({ native: true });
    const field = (id: string) => wrapper.get('[data-testid="' + id + '"]');
    await field('ai-provider-add').trigger('click');
    await vi.dynamicImportSettled();
    await flushPromises();
    await field('ai-import-toggle').trigger('click');
    await field('ai-import-text').setValue(
      JSON.stringify({
        driver: 'claudeAgent',
        displayName: 'Work',
        config: { customModels: [' team/exact ', { slug: 'team/exact', name: 'Ignored' }] },
      }),
    );
    await field('ai-import-review').trigger('click');
    await field('ai-instance-continue').trigger('click');
    expect(field('ai-custom-model-slug').element).toHaveProperty('value', 'team/exact');
    await field('ai-custom-model-name').setValue('Team');
    await field('ai-agent-instance-save').trigger('click');
    await flushPromises();
    expect(registry.execute).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'create',
        instance: expect.objectContaining({
          enabled: false,
          nativeConfig: expect.objectContaining({
            customModels: [{ slug: 'team/exact', name: 'Team' }],
          }),
        }),
      }),
    );
    expect(localClient.probeConnection).not.toHaveBeenCalled();
    await field('ai-custom-model-add').trigger('click');
    const slugs = wrapper.findAll('[data-testid="ai-custom-model-slug"]');
    await slugs[1]!.setValue('team/exact');
    expect(field('ai-native-save').attributes('disabled')).toBeDefined();
    await slugs[1]!.setValue('another');
    await field('ai-custom-model-remove').trigger('click');
    await field('ai-provider-detail').trigger('submit');
    await flushPromises();
    expect(registry.execute).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'update',
        patch: expect.objectContaining({
          nativeConfig: expect.objectContaining({ customModels: [{ slug: 'another' }] }),
        }),
      }),
    );
    await field('ai-custom-model-remove').trigger('click');
    await field('ai-provider-detail').trigger('submit');
    await flushPromises();
    expect(registry.execute).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'update',
        patch: expect.objectContaining({
          nativeConfig: expect.objectContaining({ customModels: [] }),
        }),
      }),
    );
  });

  it('reviews a T3 instance, isolates its draft and edits/removes only its new ID', async () => {
    const { wrapper, registry, localClient } = await setup({ native: true });
    const field = (id: string) => wrapper.get('[data-testid="' + id + '"]');
    await field('ai-provider-add').trigger('click');
    await vi.dynamicImportSettled();
    await flushPromises();
    await field('ai-import-toggle').trigger('click');
    await field('ai-import-text').setValue(
      JSON.stringify({
        driver: 'codex',
        displayName: 'Work',
        enabled: true,
        accentColor: '#123456',
        config: { setupMode: 'existing', binaryPath: '/fixture/codex', homePath: '/fixture/work' },
      }),
    );
    await field('ai-import-review').trigger('click');
    expect(field('ai-instance-slug').element).toHaveProperty('value', 'codex-2');
    expect(field('ai-instance-name').element).toHaveProperty('value', 'Work');
    await field('ai-instance-continue').trigger('click');
    expect(field('ai-instance-home').element).toHaveProperty('value', '/fixture/work');
    expect(field('ai-agent-wizard-config').find('summary').exists()).toBe(false);
    expect(registry.execute).not.toHaveBeenCalled();
    await field('ai-agent-instance-save').trigger('click');
    await flushPromises();
    expect(registry.execute).toHaveBeenCalledWith({
      action: 'create',
      instance: {
        driver: 'codex',
        instanceId: 'codex-2',
        name: 'Work',
        enabled: false,
        accentColor: '#123456',
        nativeConfig: {
          executablePath: '/fixture/codex',
          homePath: '/fixture/work',
          writeScopes: [],
        },
      },
    });
    expect(localClient.probeConnection).not.toHaveBeenCalled();
    expect(localClient.cachedCatalogConnection).not.toHaveBeenCalledWith('native-codex-2');
    await field('ai-native-name').setValue('Work edited');
    await field('ai-provider-detail').trigger('submit');
    await flushPromises();
    expect(registry.execute).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'update',
        instanceId: 'codex-2',
        expectedRevision: 1,
        patch: expect.objectContaining({ name: 'Work edited', enabled: false }),
      }),
    );
    await field('ai-agent-delete').trigger('click');
    await flushPromises();
    expect(registry.execute).toHaveBeenLastCalledWith({
      action: 'remove',
      instanceId: 'codex-2',
      expectedRevision: 2,
    });
    expect(wrapper.find('[data-testid="ai-provider-select-agent:codex-2"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="ai-provider-select-agent:codex"]').exists()).toBe(true);
  });
  it.each(['pi', 'opencode'])(
    'keeps a disabled %s import editable after a failed registry write',
    async (driver) => {
      const { wrapper, registry } = await setup({ native: true });
      const field = (id: string) => wrapper.get('[data-testid="' + id + '"]');
      await field('ai-provider-add').trigger('click');
      await vi.dynamicImportSettled();
      await flushPromises();
      await field('ai-import-toggle').trigger('click');
      await field('ai-import-text').setValue(JSON.stringify({ driver }));
      expect(field('ai-instance-continue').attributes('disabled')).toBeDefined();
      await field('ai-import-review').trigger('click');
      await field('ai-instance-slug').setValue(driver + '-fixture');
      await field('ai-instance-continue').trigger('click');
      registry.execute.mockRejectedValueOnce(new Error('fixture-private-error'));
      await field('ai-agent-instance-save').trigger('click');
      await flushPromises();
      expect(field('ai-agent-wizard-config').get('[role="alert"]').text()).not.toContain(
        'fixture-private-error',
      );
      expect(field('ai-instance-executable').element).toHaveProperty('value', driver);
      await field('ai-agent-instance-save').trigger('click');
      await flushPromises();
      expect(field('ai-provider-toggle-' + driver + '-fixture').attributes('data-state')).toBe(
        'unchecked',
      );
    },
  );
  it('rejects unsafe fragments without saving, echoing credentials or reusing an ACP draft', async () => {
    const { wrapper, registry, localClient } = await setup({ native: true });
    const field = (id: string) => wrapper.get('[data-testid="' + id + '"]');
    await openIdentity(wrapper, 'custom-acp');
    await field('ai-instance-continue').trigger('click');
    await field('ai-instance-acp-credential-env').setValue('FIXTURE_KEY');
    await field('ai-instance-acp-credential').setValue('fixture-private');
    await field('ai-agent-wizard-steps').findAll('button')[0]!.trigger('click');
    await field('ai-import-toggle').trigger('click');
    for (const input of [
      '{',
      '{"driver":"unknown"}',
      '{"driver":"codex","config":{"setupMode":"managed"}}',
      '{"driver":"pi","environment":{"key":"fixture-private"}}',
      '{"driver":"opencode","config":{"launchArgs":"fixture"}}',
    ]) {
      await field('ai-import-text').setValue(input);
      await field('ai-import-review').trigger('click');
      expect(field('ai-agent-wizard').find('[role="alert"]').exists()).toBe(true);
      expect(field('ai-import-text').element).toHaveProperty('value', '');
      expect(wrapper.text()).not.toContain('fixture-private');
    }
    expect(registry.execute).not.toHaveBeenCalled();
    await field('ai-import-text').setValue('{"driver":"claudeAgent"}');
    await field('ai-import-review').trigger('click');
    await field('ai-instance-continue').trigger('click');
    await field('ai-agent-instance-save').trigger('click');
    await flushPromises();
    expect(registry.execute).toHaveBeenCalledWith({
      action: 'create',
      instance: expect.objectContaining({
        driver: 'claude',
        instanceId: 'claude-2',
        enabled: false,
      }),
    });
    expect(JSON.stringify(registry.execute.mock.calls)).not.toContain('fixture-private');
    expect(localClient.probeConnection).not.toHaveBeenCalled();
  });
  it.each(['codex', 'opencode'])(
    'chooses a managed %s binary before creating the instance',
    async (driver) => {
      const { wrapper, bridge, registry } = await setup({ native: true });
      await openIdentity(wrapper, driver);
      const wizard = wrapper.get('[data-testid="ai-agent-wizard"]');
      await wizard.get('[data-testid="ai-instance-continue"]').trigger('click');
      await flushPromises();
      const panel = wizard.get('summary').element.closest('details')!;
      const path = '/fixture/' + driver;
      const installed = driver === 'codex';
      const releases = [
        {
          version: '1.0.0',
          state: installed ? 'installed' : 'missing',
          source: 'fixture',
          recommended: true,
        },
      ];
      bridge.invoke.mockResolvedValue(ok({ releases }));
      panel.open = true;
      panel.dispatchEvent(new Event('toggle'));
      await flushPromises();
      const actions = wizard.findAll('button').filter((b) => panel.contains(b.element));
      expect(actions.map((b) => b.text())).not.toContain('Uninstall');
      bridge.invoke.mockResolvedValueOnce(ok({ stage: 'done', path }));
      await actions.find((b) => b.text() === (installed ? 'Use' : 'Install'))!.trigger('click');
      await flushPromises();
      expect(wizard.get('[data-testid="ai-instance-executable"]').element).toHaveProperty(
        'value',
        path,
      );
      expect(registry.execute).not.toHaveBeenCalled();
      await wizard.get('[data-testid="ai-agent-instance-save"]').trigger('click');
      await flushPromises();
      expect(registry.execute).toHaveBeenCalledWith({
        action: 'create',
        instance: expect.objectContaining({
          driver,
          nativeConfig: expect.objectContaining({ executablePath: path }),
        }),
      });
    },
  );

  it('keeps selected and late Windows CLI paths out of a new WSL instance', async () => {
    const userAgent = vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Windows NT');
    try {
      const { wrapper, bridge } = await setup({ native: true });
      await openIdentity(wrapper);
      const wizard = wrapper.get('[data-testid="ai-agent-wizard"]');
      await wizard.get('[data-testid="ai-instance-continue"]').trigger('click');
      await flushPromises();
      const binary = wizard.get('[data-testid="ai-instance-executable"]');
      const launch = wizard.get('[data-testid="ai-agent-launch-environment"]');
      const panel = wizard.get('summary').element.closest('details')!;
      bridge.invoke.mockResolvedValue(
        ok({
          releases: [{ version: '1', state: 'installed', recommended: true, source: 'fixture' }],
        }),
      );
      panel.open = true;
      panel.dispatchEvent(new Event('toggle'));
      await flushPromises();
      const use = () =>
        wizard
          .findAll('button')
          .find((b) => panel.contains(b.element) && b.text() === 'Use')!
          .trigger('click');
      const reply = ok({ stage: 'done', path: 'C:/fixture/codex.exe' });
      bridge.invoke.mockResolvedValueOnce(reply);
      await use();
      await flushPromises();
      expect(binary.element).toHaveProperty('value', 'C:/fixture/codex.exe');
      let complete!: () => void;
      bridge.invoke.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = () => resolve(reply);
          }),
      );
      await use();
      expect(
        wizard.get('[data-testid="ai-agent-instance-save"]').attributes('disabled'),
      ).toBeDefined();
      await launch.setValue('wsl');
      expect(wizard.find('summary').exists()).toBe(false);
      expect(binary.element).toHaveProperty('value', '');
      await binary.setValue('/opt/codex');
      complete();
      await flushPromises();
      expect(binary.element).toHaveProperty('value', '/opt/codex');
    } finally {
      userAgent.mockRestore();
    }
  });

  it('does not show a managed installer when the host refuses the product despite a Windows x64 UA', async () => {
    const ua = vi
      .spyOn(window.navigator, 'userAgent', 'get')
      .mockReturnValue('Windows NT; Win64; x64');
    try {
      const { wrapper, managedStatus, localClient } = await setup({
        native: true,
        configured: ['codex'],
        managedSupported: false,
      });
      localClient.probeConnection.mockResolvedValue({
        status: 'not_installed',
        message: 'Fixture CLI missing',
      });
      await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
      await flushPromises();
      expect(wrapper.find('[data-testid="ai-provider-managed-remediation"]').exists()).toBe(false);
      await openIdentity(wrapper, 'opencode');
      const wizard = wrapper.get('[data-testid="ai-agent-wizard"]');
      await wizard.get('[data-testid="ai-instance-continue"]').trigger('click');
      await flushPromises();
      expect(wizard.find('summary').exists()).toBe(false);
      expect(managedStatus).toHaveBeenCalledWith(
        'providerMaintenance:managedOpenCode',
        expect.objectContaining({ action: 'status' }),
      );
    } finally {
      ua.mockRestore();
    }
  });

  it('discards late native capability after selecting WSL and never asks for WSL capability', async () => {
    const ua = vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Windows NT');
    try {
      const { wrapper, managedStatus } = await setup({ native: true });
      await openIdentity(wrapper);
      managedStatus.mockClear();
      let complete!: () => void;
      managedStatus.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = () => resolve(ok({ supported: true, stage: 'idle' }));
          }),
      );
      const wizard = wrapper.get('[data-testid="ai-agent-wizard"]');
      await wizard.get('[data-testid="ai-instance-continue"]').trigger('click');
      await wizard.get('[data-testid="ai-agent-launch-environment"]').setValue('wsl');
      const calls = managedStatus.mock.calls.length;
      complete();
      await flushPromises();
      expect(wizard.find('summary').exists()).toBe(false);
      expect(managedStatus.mock.calls).toHaveLength(calls);
    } finally {
      ua.mockRestore();
    }
  });

  it('keeps Windows-managed CLI actions and native discovery results out of a WSL draft', async () => {
    const userAgent = vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Windows NT');
    try {
      const { wrapper, bridge, localClient } = await setup({ native: true, configured: ['codex'] });
      localClient.probeConnection.mockResolvedValue({
        status: 'ready',
        models: [{ id: 'native-model', name: 'Native Model' }],
        resolvedExecutablePath: 'C:\\Windows-fixture\\codex.exe',
        account: { type: 'chatgpt', email: 'fixture@example.test' },
      });
      await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
      await flushPromises();
      const detail = wrapper.get('[data-testid="ai-provider-detail"]');
      expect(detail.find('[data-testid="ai-native-model"]').exists()).toBe(true);
      const managed = () =>
        wrapper.findAll('summary').find((item) => item.text().includes('MemoFlow · Codex CLI'));
      const panel = managed()!.element.closest('details')!;
      bridge.invoke.mockResolvedValueOnce(
        ok({
          releases: [
            {
              version: '0.177.4',
              state: 'installed',
              source: 'codex-fixture.zst',
              recommended: true,
            },
          ],
        }),
      );
      panel.open = true;
      panel.dispatchEvent(new Event('toggle'));
      await flushPromises();
      const use = wrapper
        .findAll('button')
        .find((item) => panel.contains(item.element) && item.text() === 'Use')!;
      let complete!: () => void;
      bridge.invoke.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = () => resolve(ok({ stage: 'done', path: 'C:\\Windows-fixture\\late.exe' }));
          }),
      );
      await use.trigger('click');
      const launch = detail.get('[data-testid="ai-agent-launch-environment"]');
      await launch.setValue('wsl');
      expect(managed()).toBeUndefined();
      expect(detail.find('[data-testid="ai-native-model"]').exists()).toBe(false);
      expect(detail.find('[data-testid="ai-provider-discovery-source"]').exists()).toBe(false);
      expect(
        detail.get('[data-testid="ai-provider-check-status"]').attributes('disabled'),
      ).toBeDefined();
      const executable = detail.get('[data-testid="ai-native-executable"]');
      await executable.setValue('/opt/fixture/codex');
      complete();
      await flushPromises();
      expect(executable.element).toHaveProperty('value', '/opt/fixture/codex');
      await launch.setValue('native');
      await flushPromises();
      expect(managed()).toBeDefined();
    } finally {
      userAgent.mockRestore();
    }
  });

  it('saves a Windows DSH provider for an explicit WSL distribution', async () => {
    const userAgent = vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Windows NT');
    try {
      const { wrapper, registry } = await setup({ native: true });
      const field = (id: string) =>
        wrapper.get('[data-testid="ai-agent-wizard"]').get('[data-testid="' + id + '"]');
      await openIdentity(wrapper, 'dsh');
      await field('ai-instance-continue').trigger('click');
      const launch = field('ai-agent-launch-environment');
      (launch.element as HTMLSelectElement).value = 'wsl';
      await launch.trigger('change');
      expect(field('ai-agent-wsl-distribution').exists()).toBe(true);
      await field('ai-agent-instance-save').trigger('click');
      expect(registry.execute).not.toHaveBeenCalled();
      await field('ai-agent-wsl-distribution').setValue('Ubuntu-24.04');
      await field('ai-instance-executable').setValue('/home/test/bin/dsh');
      await field('ai-instance-home').setValue('/home/test/.dsh');
      await field('ai-agent-instance-save').trigger('click');
      await flushPromises();
      expect(registry.execute).toHaveBeenCalledWith({
        action: 'create',
        instance: expect.objectContaining({
          driver: 'dsh',
          nativeConfig: expect.objectContaining({
            executablePath: '/home/test/bin/dsh',
            homePath: '/home/test/.dsh',
            wslDistribution: 'Ubuntu-24.04',
            writeScopes: [],
          }),
        }),
      });
    } finally {
      userAgent.mockRestore();
    }
  });

  it('rejects duplicate IDs, keeps identity/config drafts when going back and uses one footer', async () => {
    const { wrapper, registry } = await setup({ native: true });
    await openIdentity(wrapper, 'codex');
    await wrapper.get('[data-testid="ai-instance-slug"]').setValue('codex');
    expect(
      wrapper.get('[data-testid="ai-instance-continue"]').attributes('disabled'),
    ).toBeDefined();
    await wrapper.get('[data-testid="ai-instance-slug"]').setValue('codex-work');
    await wrapper.get('[data-testid="ai-instance-name"]').setValue('Codex Work');
    await wrapper.get('[data-testid="ai-instance-continue"]').trigger('click');
    await wrapper.get('[data-testid="ai-instance-home"]').setValue('/work/account');
    await wrapper
      .get('[data-testid="ai-agent-wizard"]')
      .findAll('button')
      .find((button) => button.text() === 'Back')!
      .trigger('click');
    expect(wrapper.get('[data-testid="ai-instance-name"]').element).toHaveProperty(
      'value',
      'Codex Work',
    );
    await wrapper.get('[data-testid="ai-instance-continue"]').trigger('click');
    expect(wrapper.get('[data-testid="ai-instance-home"]').element).toHaveProperty(
      'value',
      '/work/account',
    );
    await wrapper.get('[data-testid="ai-agent-instance-save"]').trigger('click');
    await flushPromises();
    expect(registry.execute).toHaveBeenCalledWith({
      action: 'create',
      instance: expect.objectContaining({
        driver: 'codex',
        instanceId: 'codex-work',
        nativeConfig: expect.objectContaining({
          homePath: '/work/account',
          writeScopes: [
            'goals:write',
            'tasks:write',
            'routines:write',
            'notifications:write',
            'schedules:write',
            'relations:write',
            'knowledge:write',
          ],
        }),
      }),
    });
    expect(wrapper.find('[data-testid="ai-provider-select-agent:codex"]').exists()).toBe(true);
    expect(wrapper.findAll('[role="listitem"]')).toHaveLength(6);
  });
  it('keeps each field label associated with its own wizard input, never the background form', async () => {
    const { wrapper } = await setup({ native: true });
    await openIdentity(wrapper, 'codex');
    const wizard = wrapper.get('[data-testid="ai-agent-wizard"]');
    const ids = wizard.findAll('input[id]').map((input) => input.attributes('id'));
    for (const id of ids) expect(wrapper.findAll(`input[id="${id}"]`)).toHaveLength(1);
    for (const label of wizard.findAll('label[for]'))
      expect(wizard.find(`input[id="${label.attributes('for')}"]`).exists()).toBe(true);
  });
  it('lets the implicit default Agent be disabled and re-enabled with Revision 0 materialization', async () => {
    const { wrapper, registry, epoch } = await setup();
    await wrapper.get('[data-testid="ai-provider-toggle-codex"]').trigger('click');
    await flushPromises();
    expect(registry.execute).toHaveBeenCalledWith({
      action: 'update',
      instanceId: 'codex',
      expectedRevision: 0,
      patch: { enabled: false },
    });
    expect(wrapper.get('[data-testid="ai-provider-toggle-codex"]').attributes('data-state')).toBe(
      'unchecked',
    );
    await wrapper.get('[data-testid="ai-provider-toggle-codex"]').trigger('click');
    await flushPromises();
    expect(registry.execute).toHaveBeenLastCalledWith({
      action: 'update',
      instanceId: 'codex',
      expectedRevision: 1,
      patch: { enabled: true },
    });
    expect(epoch.value).toBe(2);
  });
  it('shows all native defaults, reads snapshots without escaping to a probe, and persists their toggles through the registry', async () => {
    const { wrapper, registry, localClient } = await setup({ native: true });
    expect(wrapper.findAll('[role="listitem"]')).toHaveLength(5);
    expect(localClient.cachedCatalogConnection).toHaveBeenCalledTimes(5);
    expect(localClient.probeDefaultDriver).not.toHaveBeenCalled();
    expect(localClient.probeConnection).not.toHaveBeenCalled();
    expect(registry.execute).not.toHaveBeenCalled();
    for (const id of ['codex', 'claude', 'pi', 'dsh', 'antigravity'])
      expect(wrapper.find(`[data-testid="ai-provider-toggle-${id}"]`).exists()).toBe(true);
    await wrapper.get('[data-testid="ai-provider-toggle-codex"]').trigger('click');
    await flushPromises();
    expect(registry.execute).toHaveBeenCalledWith({
      action: 'update',
      instanceId: 'codex',
      expectedRevision: 0,
      patch: { enabled: false },
    });
    expect(localClient.saveConnection).not.toHaveBeenCalled();
    await wrapper.get('[data-testid="ai-provider-select-agent:codex"]').trigger('click');
    expect(wrapper.get('[data-testid="ai-provider-toggle-codex"]').attributes('data-state')).toBe(
      'unchecked',
    );
  });
  it('shows DSH resolved path and version without claiming sign-in', async () => {
    const { wrapper, localClient } = await setup({ native: true, configured: ['dsh'] });
    localClient.cachedCatalogConnection.mockResolvedValue({
      status: 'ready',
      models: [{ id: 'fixture', name: 'Fixture' }],
      version: '1.2.3',
      resolvedExecutablePath: '/fixture/bin/dsh',
    });
    await wrapper.get('[data-testid="ai-provider-select-agent:dsh"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="ai-provider-runtime-version"]').text()).toBe('v1.2.3');
    expect(wrapper.get('[data-testid="ai-provider-discovery-source"]').text()).toContain(
      '/fixture/bin/dsh',
    );
    expect(wrapper.get('[data-testid="ai-provider-discovery-hint"]').text()).toContain(
      'Login status unknown',
    );
  });
  it.each(['Windows NT', ''])('opens managed versions using host truth with UA %j', async (ua) => {
    const userAgent = vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(ua);
    try {
      const { wrapper, localClient, bridge, registry } = await setup({
        native: true,
        configured: ['codex'],
      });
      localClient.probeConnection.mockResolvedValue({
        status: 'not_installed',
        message: 'Fixture CLI missing',
      });
      await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
      await flushPromises();
      bridge.invoke.mockClear();
      bridge.invoke.mockResolvedValue(ok({ releases: [] }));
      const detail = wrapper.get('[data-testid="ai-provider-detail"]');
      const shortcut = detail.get('[data-testid="ai-provider-managed-remediation"]');
      const details = detail
        .findAll('details')
        .find((item) => item.text().startsWith('MemoFlow · Codex'))!;
      expect(details.element.hasAttribute('open')).toBe(false);
      await shortcut.trigger('click');
      expect(details.element.hasAttribute('open')).toBe(true);
      details.element.dispatchEvent(new Event('toggle'));
      await flushPromises();
      expect(bridge.invoke.mock.calls.length).toBeGreaterThan(0);
      for (const [, request] of bridge.invoke.mock.calls)
        expect(request).toMatchObject({ action: 'list' });
      expect(registry.execute).not.toHaveBeenCalled();
      // The idle managed-CLI panel must not leave a blank status region next
      // to the native connection status (Nightly packaged-gate regression).
      expect(detail.get('[data-testid="ai-provider-status"]').text()).toContain(
        'Fixture CLI missing',
      );
      expect(
        detail
          .findAll('[role="status"]')
          .filter((item) => !item.text().trim())
          .map((item) => item.html()),
      ).toEqual([]);
      if (ua) {
        await detail.get('[data-testid="ai-agent-launch-environment"]').setValue('wsl');
        expect(detail.find('[data-testid="ai-provider-managed-remediation"]').exists()).toBe(false);
      }
    } finally {
      userAgent.mockRestore();
    }
  });

  it.each([
    [undefined, 'missing', 'Install', false],
    ['0.177.3', 'missing', 'Update alongside', true],
    ['0.177.3', 'installed', 'Use', true],
    ['0.177.4', 'installed', 'Use', false],
  ])(
    'scopes the Codex update to detected managed selection %s / %s',
    async (matched, recommendedState, action, advisory) => {
      const path = '/fixture/codex';
      const { wrapper, bridge, registry } = await setup({
        native: true,
        configured: ['codex'],
        codexPath: path,
      });
      const detail = wrapper.get('[data-testid="ai-provider-detail"]');
      const panel = detail
        .findAll('details')
        .find((item) => item.text().startsWith('MemoFlow · Codex'))!;
      bridge.invoke.mockResolvedValue(
        ok({
          releases: [
            {
              version: '0.177.4',
              state: recommendedState,
              source: 'fixture',
              recommended: true,
              configured: matched === '0.177.4',
            },
            {
              version: '0.177.3',
              state: 'installed',
              source: 'fixture',
              recommended: false,
              configured: matched === '0.177.3',
            },
          ],
        }),
      );
      (panel.element as HTMLDetailsElement).open = true;
      panel.element.dispatchEvent(new Event('toggle'));
      await flushPromises();
      expect(panel.findAll('button').map((item) => item.text())).toContain(action);
      expect(panel.text().includes('This instance uses 0.177.3')).toBe(advisory);
      expect(
        bridge.invoke.mock.calls.some(
          ([, input]) => (input as { action?: string } | undefined)?.action === 'update',
        ),
      ).toBe(false);
      expect(bridge.invoke.mock.calls.at(-1)?.[1]).toMatchObject({
        action: 'list',
        configuredPath: path,
      });
      await detail.get('[data-testid="ai-native-executable"]').setValue('/fixture/another-codex');
      expect(panel.text()).not.toContain('This instance uses 0.177.3');
      expect(panel.findAll('button').map((item) => item.text())).not.toContain('Update alongside');
      if (!advisory) return;
      const binary = detail.get('[data-testid="ai-native-executable"]');
      await binary.setValue(path);
      bridge.invoke.mockResolvedValueOnce(
        ok({ stage: 'done', path: '/fixture/recommended-codex' }),
      );
      await panel
        .findAll('button')
        .find((item) => item.text() === action)!
        .trigger('click');
      await flushPromises();
      expect(bridge.invoke.mock.calls).toContainEqual([
        'providerMaintenance:managedCodex',
        expect.objectContaining({
          action: recommendedState === 'missing' ? 'update' : 'select',
          version: '0.177.4',
        }),
      ]);
      expect(binary.element).toHaveProperty('value', '/fixture/recommended-codex');
      expect(registry.execute).not.toHaveBeenCalled();
    },
  );

  it('does not publish a late managed recommendation after editing the executable draft', async () => {
    const { wrapper, bridge } = await setup({
      native: true,
      configured: ['codex'],
      codexPath: '/fixture/codex',
    });
    const detail = wrapper.get('[data-testid="ai-provider-detail"]');
    const panel = detail
      .findAll('details')
      .find((item) => item.text().startsWith('MemoFlow · Codex'))!;
    let complete!: () => void;
    bridge.invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = () =>
            resolve(
              ok({
                releases: [
                  { version: '0.177.4', state: 'missing', source: 'fixture', recommended: true },
                  {
                    version: '0.177.3',
                    state: 'installed',
                    source: 'fixture',
                    recommended: false,
                    configured: true,
                  },
                ],
              }),
            );
        }),
    );
    (panel.element as HTMLDetailsElement).open = true;
    panel.element.dispatchEvent(new Event('toggle'));
    await detail.get('[data-testid="ai-native-executable"]').setValue('/fixture/different');
    complete();
    await flushPromises();
    expect(panel.text()).not.toContain('This instance uses 0.177.3');
    expect(panel.text()).not.toContain('Update alongside');
  });

  it('renders a non-ready snapshot without starting a native probe', async () => {
    const { wrapper, localClient } = await setup({ native: true });
    localClient.cachedCatalogConnection.mockResolvedValue({
      status: 'login_required',
      message: 'Sign in through the native command',
    });
    const probesBefore = localClient.probeConnection.mock.calls.length;
    await wrapper.get('[data-testid="ai-provider-select-agent:codex"]').trigger('click');
    await flushPromises();
    expect(localClient.cachedCatalogConnection).toHaveBeenCalledWith('implicit:codex');
    expect(localClient.probeConnection).toHaveBeenCalledTimes(probesBefore);
    expect(localClient.probeDefaultDriver).not.toHaveBeenCalled();
    expect(wrapper.get('[data-testid="ai-provider-select-agent:codex"]').text()).toContain(
      'Sign in through the native command',
    );
  });
  it('clears native probe metadata while reloading a Registry for another Desktop profile', async () => {
    const { wrapper, registry, localClient } = await setup({ native: true });
    localClient.probeDefaultDriver.mockResolvedValue({
      status: 'ready',
      models: [{ id: 'codex-model', name: 'Codex model' }],
      version: '9.9.9',
    });
    await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="ai-provider-select-agent:codex"]').text()).toContain('9.9.9');
    const previous = await registry.list();
    let resolveRegistry!: (value: typeof previous) => void;
    registry.list.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRegistry = resolve;
        }),
    );
    localClient.probeDefaultDriver.mockResolvedValue({
      status: 'not_installed',
      message: 'Not installed for new profile',
    });
    await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
    expect(wrapper.findAll('[data-testid="ai-provider-list-runtime-version"]')).toHaveLength(0);
    expect(wrapper.html()).not.toContain('9.9.9');
    resolveRegistry(previous);
    await flushPromises();
    expect(wrapper.get('[data-testid="ai-provider-select-agent:codex"]').text()).toContain(
      'Not installed for new profile',
    );
    expect(wrapper.findAll('[data-testid="ai-provider-list-runtime-version"]')).toHaveLength(0);
  });

  it('shows only native-reported model capabilities and preserves exact model IDs', async () => {
    const { wrapper, localClient } = await setup({ native: true });
    localClient.probeDefaultDriver.mockResolvedValue({
      status: 'ready',
      models: [
        {
          id: 'native-precision-v1',
          name: 'Precision',
          reasoningEfforts: ['low', 'high'],
          defaultReasoningEffort: 'low',
          serviceTiers: [{ id: 'priority', name: 'Fast mode' }],
        },
        { id: 'other-native-model', name: 'Other' },
      ],
    });
    await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="ai-provider-select-agent:codex"]').trigger('click');
    await flushPromises();
    const rows = wrapper.findAll('[data-testid="ai-native-model"]');
    expect(rows).toHaveLength(2);
    expect(rows[0].get('[data-testid="ai-native-model-id"]').text()).toBe('native-precision-v1');
    expect(rows[0].get('[data-testid="ai-native-model-reasoning"]').attributes('title')).toBe(
      'low, high',
    );
    expect(rows[0].get('[data-testid="ai-native-model-service-tier"]').attributes('title')).toBe(
      'Fast mode',
    );
    expect(rows[1].get('[data-testid="ai-native-model-id"]').text()).toBe('other-native-model');
    expect(rows[1].find('[data-testid="ai-native-model-reasoning"]').exists()).toBe(false);
    expect(rows[1].find('[data-testid="ai-native-model-service-tier"]').exists()).toBe(false);
  });

  it('filters and groups models, reorders within groups and toggles the entire reported inventory', async () => {
    const { wrapper, localClient } = await setup({ native: true });
    const models = Array.from({ length: 9 }, (_, i) => ({ id: 'm' + i, name: 'Model ' + i }));
    localClient.probeDefaultDriver.mockResolvedValue({
      status: 'ready',
      modelVisibilityContext: 'mvc1:' + 'a'.repeat(64),
      models,
    });
    await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="ai-provider-select-agent:codex"]').trigger('click');
    await flushPromises();
    const ids = () =>
      wrapper.findAll('[data-testid="ai-native-model-id"]').map((row) => row.text());
    const button = (id: string) => wrapper.get('[data-testid="ai-native-model-' + id + '"]');
    await button('up:m1').trigger('click');
    expect(ids().slice(0, 2)).toEqual(['m1', 'm0']);
    await button('favorite:m2').trigger('click');
    expect(ids().slice(0, 3)).toEqual(['m2', 'm1', 'm0']);
    expect(button('up:m1').attributes('disabled')).toBeDefined();
    expect(localStorage.getItem('ai:composer:model-favorites:v1:desktop-profile-a')).toContain(
      'local:codex::m2',
    );
    await button('filter').setValue('MODEL 5');
    expect(ids()).toEqual(['m5']);
    expect(button('up:m5').attributes('disabled')).toBeDefined();
    await button('bulk').trigger('click');
    await button('filter').setValue('');
    expect(button('visible:m0').attributes('aria-checked')).toBe('false');
    expect(button('visible:m5').attributes('aria-checked')).toBe('false');
    await button('bulk').trigger('click');
    expect(button('visible:m5').attributes('aria-checked')).toBe('true');
    expect(models[0]!.id).toBe('m0');
  });

  it('can clear an unreported favorite without adding it to the verified model catalog', async () => {
    const key = 'ai:composer:model-favorites:v1:desktop-profile-a';
    localStorage.setItem(
      key,
      JSON.stringify(['local:codex::missing::model', 'local:codex-work::other']),
    );
    const { wrapper, localClient } = await setup({ native: true });
    const models = [{ id: 'reported', name: 'Reported' }];
    localClient.probeDefaultDriver.mockResolvedValue({
      status: 'ready',
      modelVisibilityContext: 'mvc1:' + 'd'.repeat(64),
      models,
    });
    await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="ai-provider-select-agent:codex"]').trigger('click');
    await flushPromises();
    const ids = () =>
      wrapper.findAll('[data-testid="ai-native-model-id"]').map((row) => row.text());
    expect(ids()).toEqual(['missing::model', 'reported']);
    expect(wrapper.find('[data-testid="ai-native-model-visible:missing::model"]').exists()).toBe(
      false,
    );
    await wrapper.get('[data-testid="ai-native-model-bulk"]').trigger('click');
    expect(
      localStorage.getItem(
        'ai:native-model-hidden:v2:desktop-profile-a:codex:mvc1:' + 'd'.repeat(64),
      ),
    ).toBe('["reported"]');
    await wrapper.get('[data-testid="ai-native-model-favorite:missing::model"]').trigger('click');
    expect(ids()).toEqual(['reported']);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual(['local:codex-work::other']);
    expect(models).toHaveLength(1);
  });

  it('stores a per-Agent model visibility preference while keeping the discovered catalog intact', async () => {
    const { wrapper, localClient } = await setup({ native: true });
    localClient.probeDefaultDriver.mockResolvedValue({
      status: 'ready',
      modelVisibilityContext: 'mvc1:' + 'a'.repeat(64),
      models: [
        { id: 'model-a', name: 'Model A' },
        { id: 'model-b', name: 'Model B' },
      ],
    });
    await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="ai-provider-select-agent:codex"]').trigger('click');
    await flushPromises();
    const toggle = wrapper.get('[data-testid="ai-native-model-visible:model-a"]');
    expect(toggle.attributes('aria-checked')).toBe('true');
    expect(toggle.attributes('data-state')).toBe('checked');
    await toggle.trigger('click');
    await flushPromises();
    expect(toggle.attributes('aria-checked')).toBe('false');
    expect(toggle.attributes('data-state')).toBe('unchecked');
    expect(wrapper.findAll('[data-testid="ai-native-model"]')).toHaveLength(2);
    expect(
      localStorage.getItem(
        'ai:native-model-hidden:v2:desktop-profile-a:codex:mvc1:' + 'a'.repeat(64),
      ),
    ).toBe('["model-a"]');
    localClient.probeDefaultDriver.mockResolvedValue({
      status: 'ready',
      models: [{ id: 'model-a', name: 'Model A' }],
      modelVisibilityContext: 'mvc1:' + 'b'.repeat(64),
    });
    await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
    await flushPromises();
    expect(
      wrapper.get('[data-testid="ai-native-model-visible:model-a"]').attributes('aria-checked'),
    ).toBe('true');
    localClient.probeDefaultDriver.mockResolvedValue({
      status: 'ready',
      models: [{ id: 'model-a', name: 'Model A' }],
      modelVisibilityContext: 'mvc1:' + 'a'.repeat(64),
    });
    await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
    await flushPromises();
    expect(
      wrapper.get('[data-testid="ai-native-model-visible:model-a"]').attributes('aria-checked'),
    ).toBe('false');
    await wrapper.get('[data-testid="ai-native-model-visible:model-a"]').trigger('click');
    await flushPromises();
    expect(
      wrapper.get('[data-testid="ai-native-model-visible:model-a"]').attributes('data-state'),
    ).toBe('checked');
    expect(
      localStorage.getItem(
        'ai:native-model-hidden:v2:desktop-profile-a:codex:mvc1:' + 'a'.repeat(64),
      ),
    ).toBe('[]');
  });

  it('masks authenticated account identity until explicitly revealed', async () => {
    const { wrapper, localClient } = await setup({ native: true });
    localClient.probeDefaultDriver.mockResolvedValue({
      status: 'ready',
      models: [{ id: 'verified-model', name: 'Verified' }],
      account: { type: 'chatgpt', email: 'alice@fixture.invalid', planType: 'team' },
    });
    await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="ai-provider-select-agent:codex"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="ai-native-auth-identity"]').text()).toBe(
      'a***@fixture.invalid',
    );
    expect(wrapper.get('[data-testid="ai-native-auth-plan"]').text()).toContain('ChatGPT Team');
    expect(wrapper.html()).not.toContain('alice@fixture.invalid');
    await wrapper.get('[data-testid="ai-native-auth-toggle"]').trigger('click');
    expect(wrapper.get('[data-testid="ai-native-auth-identity"]').text()).toBe(
      'alice@fixture.invalid',
    );
  });

  it('rejects an empty native name and saves native permissions independently of business scopes', async () => {
    const { wrapper, registry } = await setup({ native: true });
    await wrapper.get('[data-testid="ai-provider-select-agent:claude"]').trigger('click');
    await wrapper.get('[data-testid="ai-native-name"]').setValue('  ');
    expect(wrapper.get('[data-testid="ai-native-save"]').attributes('disabled')).toBeDefined();
    await wrapper.get('[data-testid="ai-native-name"]').setValue('My Claude');
    await wrapper.get('[data-testid="ai-native-home"]').setValue('/account/work');
    await wrapper.get('[data-testid="ai-provider-detail"]').trigger('submit');
    await flushPromises();
    expect(registry.execute).toHaveBeenCalledWith({
      action: 'update',
      instanceId: 'claude',
      expectedRevision: 0,
      patch: expect.objectContaining({
        name: 'My Claude',
        nativeConfig: expect.objectContaining({
          writeScopes: ['goals:write', 'tasks:write'],
          nativePermissionMode: 'supervised',
          homePath: '/account/work',
        }),
      }),
    });
  });
  it('retains unsaved form drafts when metadata did not change on recheck', async () => {
    const { wrapper } = await setup();
    await wrapper.get('[data-testid="ai-native-name"]').setValue('My draft');
    await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="ai-native-name"]').element).toHaveProperty(
      'value',
      'My draft',
    );
  });
  it('shows revision failure without claiming success or changing selection', async () => {
    const { wrapper, registry } = await setup({ native: true });
    registry.execute.mockRejectedValueOnce(new Error('CONFLICT'));
    await wrapper.get('[data-testid="ai-native-name"]').setValue('Failed draft');
    await wrapper.get('[data-testid="ai-provider-detail"]').trigger('submit');
    await flushPromises();
    expect(wrapper.find('[role="alert"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="ai-native-name"]').element).toHaveProperty(
      'value',
      'Failed draft',
    );
    expect(wrapper.get('[data-testid="ai-provider-select-agent:codex"]').text()).toContain('Codex');
  });
  it('does not render a fake saved instance when the registry is unavailable', async () => {
    const { wrapper } = await setup({ noRegistry: true });
    expect(wrapper.findAll('[role="listitem"]')).toHaveLength(0);
    expect(wrapper.get('[data-testid="ai-provider-add"]').attributes('disabled')).toBeDefined();
    expect(wrapper.get('[role="alert"]').text()).toContain('unavailable');
  });
});

it('keeps an unverified native catalog readable but disables storing a contextless visibility preference', async () => {
  const { wrapper, localClient } = await setup({ native: true });
  localClient.probeDefaultDriver.mockResolvedValue({
    status: 'ready',
    models: [{ id: 'model-a', name: 'Model A' }],
  });
  await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
  await flushPromises();
  await wrapper.get('[data-testid="ai-provider-select-agent:codex"]').trigger('click');
  await flushPromises();
  expect(
    wrapper.get('[data-testid="ai-native-model-visible:model-a"]').attributes('disabled'),
  ).toBeDefined();
  expect(wrapper.get('[data-testid="ai-native-model-visibility-unavailable"]').text()).toContain(
    'native account context',
  );
  expect(localStorage.length).toBe(0);
});

it.each(['LOCAL_AGENT_RATE_LIMITED', 'LOCAL_AGENT_QUOTA_EXHAUSTED'] as const)(
  'shows the observed %s while preserving the native catalog and enabled intent',
  async (code) => {
    const { wrapper, localClient, registry } = await setup({ native: true });
    // Execution observations belong to a saved Connection, never the implicit default driver.
    await registry.execute({
      action: 'update',
      instanceId: 'codex',
      expectedRevision: 0,
      patch: { enabled: true },
    });
    localClient.probeConnection.mockResolvedValue({
      status: 'ready',
      models: [{ id: 'native-model', name: 'Native' }],
      modelVisibilityContext: 'mvc1:' + 'a'.repeat(64),
      lastExecutionFailure: { code, modelId: 'native-model', occurredAt: 1 },
    });
    await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="ai-provider-select-agent:codex"]').trigger('click');
    await flushPromises();
    const row = wrapper.get('[data-testid="ai-provider-select-agent:codex"]');
    expect(localClient.probeConnection).toHaveBeenCalledWith('native-codex');
    expect(wrapper.get('[data-testid="ai-provider-command"]').text()).toBe('codex');
    localClient.probeConnection.mockClear();
    // The detail header owns the single check action; no same-named duplicate.
    expect(
      wrapper
        .findAll('button')
        .filter(
          (button) =>
            button.attributes('aria-label') === 'Check login and models' ||
            button.text() === 'Check login and models',
        ),
    ).toHaveLength(1);
    await wrapper.get('[data-testid="ai-provider-check-status"]').trigger('click');
    await flushPromises();
    expect(localClient.probeConnection).toHaveBeenCalledExactlyOnceWith('native-codex');
    expect(row.text()).toContain('Last request (native-model)');
    expect(row.text()).toContain(
      code === 'LOCAL_AGENT_RATE_LIMITED' ? 'rate limiting' : 'insufficient quota',
    );
    expect(row.get('.whitespace-nowrap').classes()).toContain('truncate');
    expect(wrapper.get('[data-testid="ai-provider-toggle-codex"]').attributes('data-state')).toBe(
      'checked',
    );
    expect(wrapper.findAll('[data-testid="ai-native-model"]')).toHaveLength(1);
    expect(wrapper.get('[data-testid="ai-provider-detail"]').text()).toContain(
      'Last request (native-model)',
    );
    expect(localClient.saveConnection).not.toHaveBeenCalled();
  },
);

it.each([
  'Safe startup diagnostic: native path redacted. ',
  '启动失败；本机路径与账号信息已隐藏。',
  'SafeUnbrokenDiagnostic',
])('shows the full safe 500-character status on focus and hover: %s', async (seed) => {
  const { wrapper, localClient } = await setup({ native: true, dom: true });
  const message = seed.repeat(Math.ceil(500 / seed.length)).slice(0, 500);
  const publicResult = {
    status: 'unavailable' as const,
    message,
    // Simulate ignored internal transport metadata, never part of the public message.
    stderr: 'PRIVATE_STDERR_FIXTURE',
    privatePath: 'C:\\Users\\PRIVATE_HOME_FIXTURE',
    token: 'PRIVATE_TOKEN_FIXTURE',
  };
  localClient.probeDefaultDriver.mockResolvedValue(publicResult);
  await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
  await flushPromises();
  const button = wrapper.get('[data-testid="ai-provider-select-agent:codex"]');
  const row = button.element.closest('[role="listitem"]')!;
  const inline = button.get('.whitespace-nowrap');
  expect(message).toHaveLength(500);
  expect(inline.text()).toBe(message);
  expect(inline.classes()).toContain('truncate');
  expect(row.classList.contains('h-20')).toBe(true); // Existing 20 × 4px = 80px layout token.
  expect(button.attributes('disabled')).toBeUndefined();

  (button.element as HTMLButtonElement).focus();
  await vi.waitFor(() =>
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(message),
  );
  const description = document.getElementById(button.attributes('aria-describedby'))!;
  expect(description.getAttribute('role')).toBe('tooltip');
  expect(row.contains(description)).toBe(false); // Portal cannot change row height or be clipped by it.
  expect(button.attributes('aria-label')).toBe('Codex');
  expect(inline.attributes('title')).toBeUndefined(); // Avoid a competing mouse-only browser tooltip.
  const popup = description.parentElement!;
  expect(popup.classList.contains('whitespace-pre-wrap')).toBe(true);
  expect(popup.classList.contains('break-words')).toBe(true);
  await button.trigger('keydown', { key: 'Escape' });
  await vi.waitFor(() => expect(document.querySelector('[role="tooltip"]')).toBeNull());
  expect(document.activeElement).toBe(button.element);
  (button.element as HTMLButtonElement).blur();
  button.element.dispatchEvent(
    new PointerEvent('pointermove', { pointerType: 'mouse', bubbles: true }),
  );
  await vi.waitFor(() =>
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(message),
  );
  for (const marker of [
    'PRIVATE_STDERR_FIXTURE',
    'PRIVATE_HOME_FIXTURE',
    'PRIVATE_TOKEN_FIXTURE',
  ]) {
    expect(document.body.innerHTML).not.toContain(marker);
  }
  localClient.probeDefaultDriver.mockResolvedValue({ status: 'ready', models: [] });
  await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
  await flushPromises();
  expect(button.get('.whitespace-nowrap').text()).not.toBe(message);
  expect(document.body.textContent).not.toContain(message);
  expect(
    wrapper.findAll('[role="listitem"]').every((item) => item.classes().includes('h-20')),
  ).toBe(true);
});

it('keeps disabled row status focusable, selectable and its switch keyboard-operable', async () => {
  const { wrapper, registry } = await setup({ native: true, dom: true });
  await wrapper.get('[data-testid="ai-provider-toggle-codex"]').trigger('click');
  await flushPromises();
  const button = wrapper.get('[data-testid="ai-provider-select-agent:codex"]');
  expect(button.classes()).toContain('opacity-45');
  expect(button.attributes('disabled')).toBeUndefined();
  expect(button.classes()).not.toContain('pointer-events-none');
  (button.element as HTMLButtonElement).focus();
  await vi.waitFor(() =>
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('Inactive'),
  );
  await button.trigger('keydown', { key: 'Escape' });
  await button.trigger('click');
  await flushPromises();
  expect(button.attributes('aria-current')).toBe('true');
  expect(wrapper.find('[data-testid="ai-provider-detail"]').exists()).toBe(true);
  const toggle = wrapper.get('[data-testid="ai-provider-toggle-codex"]');
  expect(toggle.attributes('data-state')).toBe('unchecked');
  await toggle.trigger('keydown', { key: 'Enter' });
  await flushPromises();
  expect(registry.execute).toHaveBeenLastCalledWith({
    action: 'update',
    instanceId: 'codex',
    expectedRevision: 1,
    patch: { enabled: true },
  });
  expect(toggle.attributes('data-state')).toBe('checked');
});

// Source-side normalization is the privacy authority. The real IPC client parses
// the DTO but that schema only bounds/validates shape; it is not a text scrubber.
// Keep one full Runtime → DTO → UI connection test. The remaining failure
// classes are asserted at their runtime owner in codex/driver.spec.ts.
it.each([
  ['rpc', 'login_required', 'Sign in using the Agent’s native login command, then refresh.', 401],
] as const)(
  'keeps %s/%s probe diagnostics private through Runtime, DTO, Tooltip and detail',
  async (kind, status, message, code) => {
    const directory = await mkdtemp(join(tmpdir(), 'memoflow-probe-privacy-'));
    vi.stubEnv('CODEX_HOME', directory);
    const flow = createNativeAgentFlowFixture(directory);
    const { local, registryClient } = nativeAgentClients(flow);
    const diagnostics =
      'PRIVATE_STDERR_FIXTURE C:\\Users\\PRIVATE_HOME_FIXTURE user@PRIVATE_ACCOUNT_FIXTURE.test api_key=PRIVATE_KEY_FIXTURE';
    const prefix = code === 401 ? '401 Unauthorized ' : 'Native startup or RPC failed ';
    flow.setProbeFailure({
      kind,
      ...(code === undefined ? {} : { code }),
      message: prefix + diagnostics,
    } as NativeProbeFailure);
    const logs = (['debug', 'info', 'log', 'warn', 'error'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );
    try {
      const { wrapper, localClient } = await setup({ native: true, dom: true });
      localClient.probeDefaultDriver.mockImplementation(async (driver) =>
        driver === 'codex'
          ? local.probeDefaultDriver(driver)
          : { status: 'not_installed', message: 'Other fixture Agent not installed' },
      );
      await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
      await vi.waitFor(() => expect(localClient.probeDefaultDriver).toHaveBeenCalledWith('codex'));
      const result = await local.probeDefaultDriver('codex');
      expect(LocalAgentStatusSchema.parse(result)).toEqual({ status, message });
      await vi.waitFor(() =>
        expect(wrapper.get('[data-testid="ai-provider-select-agent:codex"]').text()).toContain(
          message,
        ),
      );
      const button = wrapper.get('[data-testid="ai-provider-select-agent:codex"]');
      await button.trigger('click');
      await flushPromises();
      expect(wrapper.get('[data-testid="ai-provider-detail"]').text()).toContain(message);
      (button.element as HTMLButtonElement).focus();
      await vi.waitFor(() =>
        expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(message),
      );
      for (const marker of [
        'PRIVATE_STDERR_FIXTURE',
        'PRIVATE_HOME_FIXTURE',
        'PRIVATE_ACCOUNT_FIXTURE',
        'PRIVATE_KEY_FIXTURE',
      ]) {
        expect(JSON.stringify(result)).not.toContain(marker);
        expect(document.body.innerHTML).not.toContain(marker);
        expect(JSON.stringify(logs.flatMap((log) => log.mock.calls))).not.toContain(marker);
      }
      expect(flow.requests.some(([method]) => method === 'turn/start')).toBe(false);
    } finally {
      wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
      await flow.close();
      logs.forEach((log) => log.mockRestore());
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it('uses the renderer fallback when a rejected probe carries a private exception', async () => {
  const { wrapper, localClient } = await setup({ native: true, dom: true });
  localClient.probeDefaultDriver.mockRejectedValue(
    new Error(
      'PRIVATE_STDERR_FIXTURE C:\\Users\\PRIVATE_HOME_FIXTURE PRIVATE_ACCOUNT_FIXTURE@example.test api_key=PRIVATE_KEY_FIXTURE',
    ),
  );
  await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
  await flushPromises();
  const message = 'The local Agent operation failed. Check the connection and retry.';
  const button = wrapper.get('[data-testid="ai-provider-select-agent:codex"]');
  expect(button.text()).toContain(message);
  await button.trigger('click');
  await flushPromises();
  expect(wrapper.get('[data-testid="ai-provider-detail"]').text()).toContain(message);
  (button.element as HTMLButtonElement).focus();
  await vi.waitFor(() =>
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(message),
  );
  expect(document.body.innerHTML).not.toContain('PRIVATE_');
});

it.each([
  ['claude', 'https://code.claude.com/docs/en/setup#install-claude-code'],
  ['dsh', 'https://github.com/deepseek-ai/deepseek-harness#run-from-npm'],
] as const)(
  'opens only the official manual setup guide for %s by explicit click',
  async (driver, url) => {
    const { wrapper, bridge } = await setup({ native: true });
    await wrapper.get('[data-testid="ai-provider-select-agent:' + driver + '"]').trigger('click');
    await flushPromises();
    const help = wrapper.get('[data-testid="ai-manual-agent-setup"]');
    expect(help.text()).toContain('MemoFlow does not own or remove it');
    expect(bridge.invoke).not.toHaveBeenCalled();
    bridge.invoke.mockResolvedValueOnce({ ok: false });
    await help.get('button').trigger('click');
    await flushPromises();
    expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith('system:openExternalUrl', { url });
    expect(help.get('[role="status"]').text()).toContain(url);
  },
);

it('configures AGY as an official native ACP Agent rather than a model API service', async () => {
  const { wrapper, registry, client } = await setup({ native: true });
  await openIdentity(wrapper, 'antigravity');
  await wrapper.get('[data-testid="ai-instance-continue"]').trigger('click');
  await flushPromises();
  expect(wrapper.get('[data-testid="ai-instance-executable"]').element).toHaveProperty(
    'value',
    'agy_acp_server',
  );
  expect(wrapper.text()).toContain('official Antigravity ACP');
  await wrapper.get('[data-testid="ai-instance-home"]').setValue('/native/agy-profile');
  await wrapper.get('[data-testid="ai-agent-instance-save"]').trigger('click');
  await flushPromises();
  expect(registry.execute).toHaveBeenCalledWith({
    action: 'create',
    instance: expect.objectContaining({
      driver: 'antigravity',
      nativeConfig: expect.objectContaining({
        executablePath: 'agy_acp_server',
        homePath: '/native/agy-profile',
        writeScopes: [
          'goals:write',
          'tasks:write',
          'routines:write',
          'notifications:write',
          'schedules:write',
          'relations:write',
          'knowledge:write',
        ],
      }),
    }),
  });
  expect(client.probeProviderConnection).not.toHaveBeenCalled();
});

it('starts and cancels an explicit Google sign-in from the AGY provider', async () => {
  const { wrapper, localClient, bridge } = await setup({
    native: true,
    configured: ['antigravity'],
    dom: true,
  });
  localClient.probeConnection.mockResolvedValue({
    status: 'login_required',
    message: 'Sign in using the Agent’s native login command, then refresh.',
  });
  await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
  await flushPromises();
  await flushPromises();
  const provider = wrapper.get('[data-testid="ai-provider-select-agent:antigravity"]');
  expect(provider.text()).toContain('Not signed in to Google. Sign in to continue.');
  expect(provider.text()).not.toContain('native login command');
  await provider.trigger('click');
  await flushPromises();
  expect(wrapper.text()).not.toContain('Sign in using the Agent');
  expect(bridge.invoke).not.toHaveBeenCalled();

  const authorizationUrl =
    'https://accounts.google.com/o/oauth2/v2/auth?client_id=fixture&redirect_uri=http%3A%2F%2F127.0.0.1%3A43179%2F&response_type=code&state=state-1';
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  });
  await wrapper.get('[data-testid="ai-agy-login"]').trigger('click');
  await flushPromises();
  expect(localClient.startLogin).toHaveBeenCalledWith('native-antigravity');
  expect(bridge.invoke).toHaveBeenCalledWith('system:openExternalUrl', { url: authorizationUrl });
  expect(wrapper.get('[data-testid="ai-agy-login-status"]').text()).toContain(
    'Google sign-in is open in your browser',
  );
  await wrapper.get('[data-testid="ai-agy-login-copy"]').trigger('click');
  await flushPromises();
  expect(writeText).toHaveBeenCalledWith(authorizationUrl);
  expect(wrapper.get('[data-testid="ai-agy-login-copy"]').text()).toBe('Link copied');

  await wrapper.get('[data-testid="ai-agy-login-cancel"]').trigger('click');
  await flushPromises();
  expect(localClient.cancelLogin).toHaveBeenCalledWith('native-antigravity', 'flow-1');
  expect(wrapper.get('[data-testid="ai-agy-login-status"]').text()).toBe(
    'Google sign-in was cancelled.',
  );
});

it('restores a pending AGY authorization after changing provider tabs without restarting it', async () => {
  const { wrapper, localClient, bridge } = await setup({
    native: true,
    configured: ['antigravity'],
    dom: true,
  });
  const authorizationUrl =
    'https://accounts.google.com/o/oauth2/v2/auth?client_id=fixture&redirect_uri=http%3A%2F%2F127.0.0.1%3A43179%2F&response_type=code&state=pending-flow';
  localClient.loginStatus.mockResolvedValue({
    phase: 'waiting',
    flowId: 'pending-flow',
    authorizationUrl,
    expiresAt: Date.now() + 300_000,
    failure: null,
  });
  await wrapper.get('[data-testid="ai-provider-select-agent:antigravity"]').trigger('click');
  await flushPromises();
  expect(wrapper.get('[data-testid="ai-agy-login-status"]').text()).toContain(
    'Google sign-in is open in your browser',
  );
  expect(wrapper.get('[data-testid="ai-agy-login-open"]').exists()).toBe(true);
  expect(bridge.invoke).not.toHaveBeenCalled();
  expect(localClient.startLogin).not.toHaveBeenCalled();

  await wrapper.get('[data-testid="ai-provider-select-agent:codex"]').trigger('click');
  await flushPromises();
  await wrapper.get('[data-testid="ai-provider-select-agent:antigravity"]').trigger('click');
  await flushPromises();

  expect(localClient.loginStatus).toHaveBeenCalledTimes(2);
  expect(wrapper.get('[data-testid="ai-agy-login-cancel"]').exists()).toBe(true);
  expect(wrapper.get('[data-testid="ai-agy-login-open"]').exists()).toBe(true);
  expect(bridge.invoke).not.toHaveBeenCalled();
  await wrapper.get('[data-testid="ai-agy-login-cancel"]').trigger('click');
  await flushPromises();
  expect(localClient.cancelLogin).toHaveBeenCalledWith('native-antigravity', 'pending-flow');
});

it('shows a native Windows browser waiting state without exposing an authorization link', async () => {
  const { wrapper, localClient, bridge } = await setup({
    native: true,
    configured: ['antigravity'],
    dom: true,
  });
  localClient.loginStatus.mockResolvedValue({
    phase: 'waiting',
    flowId: 'browser-flow',
    authorizationUrl: null,
    expiresAt: Date.now() + 300_000,
    failure: null,
  });
  await wrapper.get('[data-testid="ai-provider-select-agent:antigravity"]').trigger('click');
  await flushPromises();
  expect(wrapper.get('[data-testid="ai-agy-login-status"]').text()).toContain(
    'Complete Google sign-in in your system browser',
  );
  expect(wrapper.get('[data-testid="ai-agy-login-cancel"]').exists()).toBe(true);
  expect(wrapper.find('[data-testid="ai-agy-login-link"]').exists()).toBe(false);
  expect(bridge.invoke).not.toHaveBeenCalled();
});

it('restores the ACP starting phase on remount instead of offering another login', async () => {
  const { wrapper, localClient } = await setup({
    native: true,
    configured: ['antigravity'],
  });
  localClient.loginStatus.mockResolvedValue({
    phase: 'starting',
    flowId: 'startup-flow',
    authorizationUrl: null,
    expiresAt: Date.now() + 300_000,
    failure: null,
  });
  await wrapper.get('[data-testid="ai-provider-select-agent:antigravity"]').trigger('click');
  await flushPromises();
  expect(wrapper.get('[data-testid="ai-agy-login-status"]').text()).toContain(
    'Starting the official ACP server',
  );
  expect(wrapper.find('[data-testid="ai-agy-login"]').exists()).toBe(false);
  await wrapper.get('[data-testid="ai-provider-select-agent:claude"]').trigger('click');
  await flushPromises();
  await wrapper.get('[data-testid="ai-provider-select-agent:antigravity"]').trigger('click');
  await flushPromises();
  expect(localClient.loginStatus).toHaveBeenCalledTimes(2);
  expect(wrapper.find('[data-testid="ai-agy-login"]').exists()).toBe(false);
  expect(wrapper.get('[data-testid="ai-agy-login-cancel"]').exists()).toBe(true);
});

it('uses the models already verified by an AGY login without a second native probe', async () => {
  const { wrapper, localClient } = await setup({
    native: true,
    configured: ['antigravity'],
  });
  localClient.probeConnection.mockResolvedValue({
    status: 'login_required',
    message: 'Sign in to Google',
  });
  localClient.loginStatus.mockResolvedValue({
    phase: 'idle',
    flowId: null,
    authorizationUrl: null,
    expiresAt: null,
    failure: null,
  });
  await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
  await flushPromises();
  await wrapper.get('[data-testid="ai-provider-select-agent:antigravity"]').trigger('click');
  await flushPromises();
  const checkedBeforeLogin = localClient.probeConnection.mock.calls.length;
  localClient.startLogin.mockResolvedValueOnce({
    phase: 'succeeded',
    flowId: 'verified-flow',
    authorizationUrl: null,
    expiresAt: null,
    failure: null,
    status: {
      status: 'ready',
      models: [{ id: 'google-verified-model', name: 'Google Verified Model' }],
      modelVisibilityContext: 'mvc1:' + 'a'.repeat(64),
    },
  });
  await wrapper.get('[data-testid="ai-agy-login"]').trigger('click');
  await flushPromises();
  expect(wrapper.get('[data-testid="ai-agy-login-status"]').text()).toContain(
    'Google account connected',
  );
  expect(wrapper.get('[data-testid="ai-provider-select-agent:antigravity"]').text()).toContain(
    '1 model',
  );
  expect(wrapper.get('[data-testid="ai-native-model-id"]').text()).toBe('google-verified-model');
  expect(localClient.probeConnection).toHaveBeenCalledTimes(checkedBeforeLogin);
});

it('keeps verified AGY models when an earlier native probe times out afterwards', async () => {
  const { wrapper, localClient } = await setup({
    native: true,
    configured: ['antigravity'],
  });
  let rejectPending!: (error: Error) => void;
  localClient.probeConnection.mockImplementation(
    () =>
      new Promise<LocalAgentStatus>((_resolve, reject) => {
        rejectPending = reject;
      }),
  );
  const baseline = localClient.probeConnection.mock.calls.length;
  await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
  await vi.waitFor(() => {
    expect(localClient.probeConnection.mock.calls.length).toBeGreaterThan(baseline);
  });
  localClient.loginStatus.mockResolvedValue({
    phase: 'succeeded',
    flowId: 'verified-flow',
    authorizationUrl: null,
    expiresAt: null,
    failure: null,
    status: {
      status: 'ready',
      models: [{ id: 'verified-after-login', name: 'Verified After Login' }],
      modelVisibilityContext: 'mvc1:' + 'b'.repeat(64),
    },
  });
  await wrapper.get('[data-testid="ai-provider-select-agent:antigravity"]').trigger('click');
  await flushPromises();
  expect(wrapper.get('[data-testid="ai-native-model-id"]').text()).toBe('verified-after-login');
  expect(wrapper.get('[data-testid="ai-provider-select-agent:antigravity"]').text()).toContain(
    '1 model',
  );

  // The old probe belongs to an earlier snapshot. An error cannot replace
  // a newer verified catalog with a misleading unavailable status.
  rejectPending(new Error('old probe timed out'));
  await flushPromises();
  expect(wrapper.get('[data-testid="ai-native-model-id"]').text()).toBe('verified-after-login');
  expect(wrapper.get('[data-testid="ai-provider-select-agent:antigravity"]').text()).toContain(
    '1 model',
  );
});

it('skips the redundant AGY scan if Google verified models while earlier providers were checked', async () => {
  const { wrapper, localClient } = await setup({
    native: true,
    configured: ['antigravity'],
  });
  let finishCodex!: (value: LocalAgentStatus) => void;
  const beforeCodex = localClient.probeDefaultDriver.mock.calls.length;
  localClient.probeDefaultDriver.mockImplementation((driver) =>
    driver === 'codex'
      ? new Promise<LocalAgentStatus>((resolve) => {
          finishCodex = resolve;
        })
      : Promise.resolve({ status: 'not_installed', message: 'Not installed' }),
  );
  await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
  await vi.waitFor(() => {
    expect(localClient.probeDefaultDriver.mock.calls.length).toBeGreaterThan(beforeCodex);
  });
  localClient.loginStatus.mockResolvedValue({
    phase: 'succeeded',
    flowId: 'already-verified',
    authorizationUrl: null,
    expiresAt: null,
    failure: null,
    status: {
      status: 'ready',
      models: [{ id: 'ready-while-scanning', name: 'Ready While Scanning' }],
    },
  });
  await wrapper.get('[data-testid="ai-provider-select-agent:antigravity"]').trigger('click');
  await flushPromises();
  expect(wrapper.get('[data-testid="ai-native-model-id"]').text()).toBe('ready-while-scanning');
  // Selecting an unchecked Agent can start a probe before its restored login
  // is read; the completed login supersedes it and no *later* recheck is allowed.
  const callsAfterVerification = localClient.probeConnection.mock.calls.length;

  finishCodex({ status: 'not_installed', message: 'Not installed' });
  await vi.waitFor(() => expect(localClient.probeDefaultDriver).toHaveBeenCalledWith('dsh'));
  await flushPromises();
  expect(localClient.probeConnection).toHaveBeenCalledTimes(callsAfterVerification);
  expect(wrapper.get('[data-testid="ai-native-model-id"]').text()).toBe('ready-while-scanning');
});

it('offers sign-out only through the official ACP capability', async () => {
  const { wrapper, localClient, bridge } = await setup({
    native: true,
    configured: ['antigravity'],
  });
  localClient.probeConnection.mockResolvedValue({
    status: 'ready',
    models: [{ id: 'native-model', name: 'Native Model' }],
  });
  await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
  await flushPromises();
  await flushPromises();
  await wrapper.get('[data-testid="ai-provider-select-agent:antigravity"]').trigger('click');
  await flushPromises();
  expect(bridge.invoke).not.toHaveBeenCalled();
  await wrapper.get('[data-testid="ai-agy-sign-out"]').trigger('click');
  await flushPromises();
  expect(localClient.signOut).toHaveBeenCalledWith('native-antigravity');
});

it.each([
  'https://evil.example/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A43179%2F&response_type=code&state=x',
  ...['code', 'access_token', 'refresh_token', 'id_token', 'token'].map(
    (parameter) =>
      `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A43179%2F&response_type=code&state=x&${parameter}=private-value`,
  ),
])(
  'rejects an unsafe login URL before renderer display, browser or clipboard: %s',
  async (authorizationUrl) => {
    const { wrapper, localClient, bridge } = await setup({
      native: true,
      configured: ['antigravity'],
      dom: true,
    });
    localClient.probeConnection.mockResolvedValue({ status: 'login_required', message: 'Sign in' });
    await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="ai-provider-select-agent:antigravity"]').trigger('click');
    await flushPromises();
    localClient.startLogin.mockResolvedValue({
      phase: 'waiting',
      flowId: 'unsafe-flow',
      authorizationUrl,
      expiresAt: Date.now() + 300_000,
      failure: null,
    });
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await wrapper.get('[data-testid="ai-agy-login"]').trigger('click');
    await flushPromises();
    const copy = wrapper.find('[data-testid="ai-agy-login-copy"]');
    if (copy.exists()) await copy.trigger('click');
    expect(bridge.invoke).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
    expect(copy.exists()).toBe(false);
    expect(wrapper.html()).not.toContain(authorizationUrl);
    wrapper.unmount();
  },
);

describe('AI settings layered subpage IA and lazy activity logs', () => {
  it('hides governance subpage entries on Web when local capability is unavailable', async () => {
    const { wrapper } = await setup({ native: false });
    expect(wrapper.find('[data-testid="ai-governance-navigation"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="ai-external-mcp-audit"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="ai-permission-activity-list"]').exists()).toBe(false);
  });

  it('keeps long audit lists off the AI overview and lazy-loads each activity tab independently', async () => {
    const identityScope = ref('profile-a');
    const getMcpEndpoint = vi.fn(async () => ({
      url: 'http://127.0.0.1:4123/mcp',
      discoveryPath: '~/.memoflow/local-mcp.json',
    }));
    const listMcpClients = vi.fn(async () => [
      {
        id: 'client-1',
        name: 'Codex CLI',
        writeScopes: [],
        tokenPrefix: 'mf_abc123',
        createdAt: 1000,
        revokedAt: null,
      },
    ]);
    const listGatewayAudit = vi.fn(async () => [
      {
        id: 'gw-1',
        version: '1' as const,
        at: 5000,
        connectionId: 'client-1',
        origin: 'client' as const,
        tool: 'tasks.list',
        effect: 'read' as const,
        scopeDecision: 'allowed' as const,
        outcome: 'ok',
        durationMs: 14,
        requestId: 'req-secret-1',
        traceId: 'trace-secret-1',
      },
    ]);
    const permissions = vi.fn(async () => ({
      settings: { preset: 'confirm_each' as const, agentPresets: {}, revision: 1 },
      rules: [],
      audit: [
        {
          id: 'perm-1',
          occurredAt: 6000,
          agentId: 'codex',
          conversationId: null,
          operationId: 'task.update',
          object: 'task' as const,
          action: 'update' as const,
          decision: 'ask' as const,
          decidedBy: 'user' as const,
          ruleId: null,
          risks: ['bulk' as const],
          execution: 'succeeded' as const,
        },
      ],
    }));

    const wrapper = mount(AISettings, {
      global: {
        plugins: [
          createI18n({ legacy: false, locale: 'en-US', messages: productionLocaleMessages }),
        ],
        provide: {
          [AI_CLIENT_KEY as symbol]: {
            listProviders: vi.fn(async () => ok([])),
            getProviderCatalog: vi.fn(async () => ok([])),
          },
          [AI_CONFIGURATION_REVISION_KEY as symbol]: ref(0),
          [SERVER_STATE_IDENTITY_SCOPE_KEY as symbol]: () => identityScope.value,
          [AI_LOCAL_AGENT_KEY as symbol]: {
            listConnections: vi.fn(async () => []),
            cachedCatalogConnection: vi.fn(async () => null),
            getMcpEndpoint,
            listMcpClients,
            listGatewayAudit,
            permissions,
          },
          [AI_AGENT_REGISTRY_KEY as symbol]: {
            list: vi.fn(async () => ({ instances: [instance('codex')], bindings: [] })),
            execute: vi.fn(),
          },
        },
      },
    });
    wrappers.push(wrapper);
    await flushPromises();
    await flushPromises();

    // Overview shows compact submenu entries with summaries, and never loads/renders gateway audit.
    expect(wrapper.find('[data-testid="ai-governance-navigation"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="ai-nav-mcp-clients-summary"]').text()).toContain('1 active');
    expect(wrapper.get('[data-testid="ai-nav-permissions-summary"]').text()).toContain(
      'Ask before writing',
    );
    expect(listGatewayAudit).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="ai-external-mcp-audit"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="ai-permission-activity-list"]').exists()).toBe(false);

    // Entering MCP subpage mounts ExternalMcpClients without querying audit, then jumps to Activity MCP tab.
    await wrapper.get('[data-testid="ai-nav-mcp-clients"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="ai-external-mcp-clients"]').exists()).toBe(true);
    expect(listGatewayAudit).not.toHaveBeenCalled();

    await wrapper.get('[data-testid="ai-external-mcp-open-activity"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="ai-activity-panel-mcp"]').exists()).toBe(true);
    expect(listGatewayAudit).toHaveBeenCalledTimes(1);
    expect(listGatewayAudit).toHaveBeenCalledWith(20);
    const mcpAuditText = wrapper.get('[data-testid="ai-external-mcp-audit"]').text();
    expect(mcpAuditText).toContain('tasks.list');
    expect(mcpAuditText).toContain('Codex CLI');
    expect(mcpAuditText).not.toContain('req-secret-1');
    expect(mcpAuditText).not.toContain('trace-secret-1');

    // Permissions tab stays lazy until selected, and keeps distinct contract rows.
    const permCallsBeforeTab = permissions.mock.calls.length;
    await wrapper.get('[data-testid="ai-activity-tab-permissions"]').trigger('click');
    await flushPromises();
    expect(permissions.mock.calls.length).toBe(permCallsBeforeTab + 1);
    const permAuditText = wrapper.get('[data-testid="ai-permission-activity-list"]').text();
    expect(permAuditText).toContain('Tasks · Update');
    expect(permAuditText).toContain('Ask');
    expect(permAuditText).toContain('Succeeded');
    expect(permAuditText).toContain('Bulk');

    // Back returns to overview; Permissions subpage jumps directly to Permissions tab.
    await wrapper.get('[data-testid="ai-subpage-back"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="ai-governance-navigation"]').exists()).toBe(true);

    await wrapper.get('[data-testid="ai-nav-permissions"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="ai-permission-settings"]').exists()).toBe(true);
    await wrapper.get('[data-testid="ai-permission-open-activity"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="ai-activity-panel-permissions"]').exists()).toBe(true);

    // Switching identity clears cached audit records and isolates errors per tab.
    listGatewayAudit.mockRejectedValueOnce(new Error('gateway failed'));
    identityScope.value = 'profile-b';
    await flushPromises();
    expect(wrapper.find('[data-testid="ai-permission-activity-list"]').exists()).toBe(true);
    await wrapper.get('[data-testid="ai-activity-tab-mcp"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="ai-activity-mcp-error"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain('tasks.list');
  });
});

describe('Provider settings block and custom Provider CRUD', () => {
  const savedId = '11111111-1111-4111-8111-111111111111';

  async function openCreateDialog(
    wrapper: VueWrapper,
    client: Awaited<ReturnType<typeof setup>>['client'],
  ) {
    client.getProviderCatalog.mockResolvedValueOnce(
      ok([catalogEntry('openai'), catalogEntry('custom')]),
    );
    await wrapper.get('[data-testid="ai-provider-config-add"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="ai-provider-config-catalog-custom"]').trigger('click');
    await flushPromises();
  }

  it('shows an empty-state guide and never loads the catalogue before the dialog opens', async () => {
    const { wrapper, client } = await setup();
    expect(wrapper.find('[data-testid="ai-provider-config-section"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="ai-provider-config-empty"]').exists()).toBe(true);
    expect(client.getProviderCatalog).not.toHaveBeenCalled();
    // The built-in vendor catalogue stays hidden until the user asks to add a provider.
    expect(wrapper.text()).not.toMatch(/OpenRouter|DeepSeek|Gemini/);
  });

  it('adds a custom Provider through an app-owned form and applies it to the live registry', async () => {
    const { wrapper, client, epoch } = await setup();
    await openCreateDialog(wrapper, client);
    await wrapper.get('[data-testid="ai-provider-config-name"]').setValue('My Gateway');
    await wrapper
      .get('[data-testid="ai-provider-config-base-url"]')
      .setValue('https://llm.example.com/v1');
    await wrapper.get('[data-testid="ai-provider-config-api-key"]').setValue('sk-test-secret');

    await wrapper.get('[data-testid="ai-provider-config-verify"]').trigger('click');
    await flushPromises();
    expect(client.probeProviderConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        catalogId: 'custom',
        baseUrl: 'https://llm.example.com/v1',
        apiKey: 'sk-test-secret',
      }),
    );
    expect(wrapper.find('[data-testid="ai-provider-config-verified"]').exists()).toBe(true);

    await wrapper.get('[data-testid="ai-provider-config-model-model-2"]').trigger('click');
    await wrapper.get('[data-testid="ai-provider-config-save"]').trigger('click');
    await flushPromises();

    expect(client.commitProviderOnboarding).toHaveBeenCalledWith({
      onboardingId: 'single-use-onboarding-handle',
      name: 'My Gateway',
      defaultModelId: 'model-2',
      isDefault: false,
    });
    // The created Provider is immediately part of the list the model registry reads.
    expect(
      wrapper
        .find('[data-testid="ai-provider-config-item-22222222-2222-4222-8222-222222222222"]')
        .exists(),
    ).toBe(true);
    expect(epoch.value).toBeGreaterThan(0);
  });

  it('blocks verification until the API Key and an HTTPS endpoint are valid', async () => {
    const { wrapper, client } = await setup();
    await openCreateDialog(wrapper, client);
    await wrapper.get('[data-testid="ai-provider-config-name"]').setValue('My Gateway');
    await wrapper
      .get('[data-testid="ai-provider-config-base-url"]')
      .setValue('http://insecure.example.com/v1');

    const verify = wrapper.get('[data-testid="ai-provider-config-verify"]');
    expect(verify.attributes('disabled')).toBeDefined();
    await wrapper.get('[data-testid="ai-provider-config-api-key"]').setValue('sk-test-secret');
    expect(
      wrapper.get('[data-testid="ai-provider-config-verify"]').attributes('disabled'),
    ).toBeDefined();
    expect(client.probeProviderConnection).not.toHaveBeenCalled();
  });

  it('masks the credential and never renders the vault reference or API Key', async () => {
    const { wrapper } = await setup({ bound: true });
    const mask = wrapper.get(`[data-testid="ai-provider-config-credential-${savedId}"]`);
    expect(mask.text()).toContain('••');
    expect(wrapper.text()).not.toContain('opaque-host-secret');
    expect(wrapper.text()).not.toContain('sk-test-secret');
  });

  it('confirms before deleting and only removes after confirmation', async () => {
    const { wrapper, client } = await setup({ bound: true });
    confirmMock.mockResolvedValueOnce(false);
    await wrapper.get(`[data-testid="ai-provider-config-delete-${savedId}"]`).trigger('click');
    await flushPromises();
    expect(confirmMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ variant: 'destructive' }),
    );
    expect(client.deleteProvider).not.toHaveBeenCalled();

    await wrapper.get(`[data-testid="ai-provider-config-delete-${savedId}"]`).trigger('click');
    await flushPromises();
    expect(client.deleteProvider).toHaveBeenCalledWith(savedId);
  });

  it('renames a saved Provider from the edit form without touching its secret', async () => {
    const { wrapper, client } = await setup({ bound: true });
    await wrapper.get(`[data-testid="ai-provider-config-edit-${savedId}"]`).trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="ai-provider-config-name"]').setValue('Renamed service');
    await wrapper.get('[data-testid="ai-provider-config-save"]').trigger('click');
    await flushPromises();
    expect(client.updateProvider).toHaveBeenCalledWith(savedId, { name: 'Renamed service' });
    expect(client.commitProviderReplacement).not.toHaveBeenCalled();
  });

  it('toggles a saved Provider active state and marks another one default', async () => {
    const { wrapper, client } = await setup({ bound: true });
    await wrapper.get(`[data-testid="ai-provider-config-toggle-${savedId}"]`).trigger('click');
    await flushPromises();
    expect(client.updateProvider).toHaveBeenCalledWith(savedId, { isActive: false });

    await wrapper.get(`[data-testid="ai-provider-config-default-${savedId}"]`).trigger('click');
    await flushPromises();
    expect(client.setDefaultProvider).toHaveBeenCalledWith(savedId);
  });
});

it('only fetches ACP metadata on demand and reviews a disabled local instance without probing', async () => {
  const { wrapper, registry, localClient } = await setup({ native: true });
  const field = (id: string) => wrapper.get('[data-testid="' + id + '"]');
  await field('ai-provider-add').trigger('click');
  await vi.dynamicImportSettled();
  await flushPromises();
  expect(localClient.readAcpCatalog).not.toHaveBeenCalled();
  await field('acp-catalog-load').trigger('click');
  await flushPromises();
  expect(field('acp-catalog-goose').attributes('disabled')).toBeDefined();
  await field('acp-catalog-search').setValue('cli geM');
  expect(wrapper.find('[data-testid="acp-catalog-goose"]').exists()).toBe(false);
  expect(localClient.readAcpCatalog).toHaveBeenCalledTimes(1);
  await field('acp-catalog-gemini').trigger('click');
  expect(field('ai-instance-name').element).toHaveProperty('value', 'Gemini CLI');
  await field('ai-instance-continue').trigger('click');
  expect(registry.execute).not.toHaveBeenCalled();
  await field('ai-agent-instance-save').trigger('click');
  await flushPromises();
  expect(registry.execute).toHaveBeenCalledExactlyOnceWith({
    action: 'create',
    instance: expect.objectContaining({
      driver: 'gemini',
      enabled: false,
      nativeConfig: expect.objectContaining({ executablePath: 'gemini', writeScopes: [] }),
    }),
  });
  expect(localClient.probeConnection).not.toHaveBeenCalled();
});

it('saves the selected managed executable and asks that same Codex for its model catalog', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'memoflow-managed-flow-'));
  vi.stubEnv('CODEX_HOME', directory);
  const flow = createNativeAgentFlowFixture(directory);
  const { local, registryClient } = nativeAgentClients(flow);
  const executable = join(directory, 'managed-codex', '0.177.4', 'codex');
  try {
    const { wrapper, registry, localClient, bridge } = await setup({ native: true });
    const original = (await registry.list()).instances.find((item) => item.instanceId === 'codex')!;
    await registryClient.execute({
      action: 'create',
      instance: {
        instanceId: original.instanceId,
        driver: original.driver,
        name: original.name,
        accentColor: original.accentColor,
        enabled: original.enabled,
        nativeConfig: original.nativeConfig,
      },
    });
    registry.list.mockImplementation(() => registryClient.list());
    registry.execute.mockImplementation(
      (raw) =>
        registryClient.execute(AgentRegistryCommandSchema.parse(raw)) as ReturnType<
          typeof registry.execute
        >,
    );
    localClient.listConnections.mockImplementation(() => local.listConnections());
    localClient.probeConnection.mockImplementation((...args: unknown[]) =>
      local.probeConnection(String(args[0])),
    );
    localClient.cachedCatalogConnection.mockImplementation((id) =>
      local.cachedCatalogConnection(id),
    );
    await wrapper.get('[data-testid="ai-provider-recheck"]').trigger('click');
    await flushPromises();
    const summary = wrapper
      .findAll('summary')
      .find((item) => item.text().includes('MemoFlow · Codex CLI'))!;
    const panel = summary.element.closest('details')!;
    bridge.invoke.mockResolvedValueOnce(
      ok({
        releases: [
          {
            version: '0.177.4',
            state: 'installed',
            source: 'codex-fixture.zst',
            recommended: true,
          },
        ],
      }),
    );
    panel.open = true;
    panel.dispatchEvent(new Event('toggle'));
    await flushPromises();
    bridge.invoke.mockResolvedValue(ok({ stage: 'done', path: executable }));
    const button = (text: string) =>
      wrapper
        .findAll('button')
        .find((item) => panel.contains(item.element) && item.text() === text)!;
    await vi.waitFor(() => expect(button('Use').attributes('disabled')).toBeUndefined());
    await button('Use').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="ai-native-executable"]').element).toHaveProperty(
      'value',
      executable,
    );
    await wrapper.get('[data-testid="ai-provider-detail"]').trigger('submit');
    await flushPromises();
    const saved = (await registryClient.list()).instances.find(
      (item) => item.instanceId === 'codex',
    );
    expect(saved?.nativeConfig?.executablePath).toBe(executable);
    const refresh = wrapper
      .findAll('button')
      .find((item) => item.text().includes('Refresh models'))!;
    await refresh.trigger('click');
    await vi.waitFor(() => expect(wrapper.html()).toContain('fixture-model'));
    expect(flow.modelListExecutables).toContain(executable);
    expect(flow.requests.some(([method]) => method === 'model/list')).toBe(true);
    expect(flow.requests.some(([method]) => method === 'turn/start')).toBe(false);
  } finally {
    wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
    await flow.close();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

describe('AI settings external memory services (M19, #1673)', () => {
  const configId = 'b4a89270-ff8e-449f-9f77-b5b5b90cdab4';
  const description = {
    serviceId: 'external.mnemosyne',
    contractVersion: 1 as const,
    displayName: 'Mnemosyne',
    description: 'External Mnemosyne memory service',
    kind: 'external' as const,
    transport: 'streamable-http' as const,
    auth: { kind: 'bearer' as const, optional: true },
    toolMap: {
      search: {
        tool: 'mnemosyne_recall',
        args: { query: '{query}', limit: '{limit}', bank: '{bank}' },
      },
      get: { tool: 'mnemosyne_get', args: { memory_id: '{itemId}', bank: '{bank}' } },
      remember: { tool: 'mnemosyne_remember', args: { content: '{text}', bank: '{bank}' } },
    },
  };
  const baseConfig = {
    configId,
    serviceId: 'external.mnemosyne',
    sourceId: 'external.mnemosyne.b1d1b39f',
    displayName: 'Mnemosyne home',
    endpoint: 'https://memory.example.test:8443/mcp',
    endpointLabel: 'https://memory.example.test:8443',
    bank: 'personal',
    toolMap: description.toolMap,
    credentialConfigured: true,
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    verifiedAt: null,
    verification: 'unverified' as const,
  };
  const verifiedConfig = {
    ...baseConfig,
    verification: 'verified' as const,
    verifiedAt: 1000,
  };
  const readOnlyDescription = {
    ...description,
    serviceId: 'external.notes',
    displayName: 'Notes',
    toolMap: {
      search: { tool: 'notes_find', args: { q: '{query}', ns: '{bank}' } },
    },
  };

  function mountWith(services: unknown[], descriptions = [description]) {
    const memory = {
      discover: vi.fn(async () => ({ status: 'ok', value: { sources: [], bindings: [] } })),
      list: vi.fn(async () => ({ status: 'ok', value: { descriptions, services } })),
      save: vi.fn(async () => ({ status: 'ok', value: baseConfig })),
      remove: vi.fn(async () => ({ status: 'ok', value: null })),
      probe: vi.fn(async () => ({
        status: 'ok',
        value: {
          status: 'ok',
          capabilities: { search: true, get: true, remember: true },
          tools: ['mnemosyne_recall', 'mnemosyne_get', 'mnemosyne_remember'],
          destinationLabel: 'https://memory.example.test:8443',
          verifiedAt: 1000,
        },
      })),
      bind: vi.fn(async () => ({
        status: 'ok',
        value: {
          agentInstanceId: 'codex',
          bindingId: 'b1',
          bindingVersion: 1,
          access: 'read_write',
          defaultWrite: false,
          sourceId: 'external.mnemosyne',
          displayName: 'Mnemosyne home',
          state: 'active',
        },
      })),
      unbind: vi.fn(async () => ({ status: 'ok', value: null })),
    };
    installSettingUiHost({ ...memory, serviceSettings: memory } as never);
    const wrapper = mount(AISettings, {
      global: {
        stubs: { teleport: true, DialogContent: { template: '<div><slot /></div>' } },
        plugins: [
          createI18n({ legacy: false, locale: 'en-US', messages: productionLocaleMessages }),
        ],
        provide: {
          [AI_CLIENT_KEY as symbol]: {
            listProviders: vi.fn(async () => ok([])),
            getProviderCatalog: vi.fn(async () => ok([])),
          },
          [AI_CONFIGURATION_REVISION_KEY as symbol]: ref(0),
          [SERVER_STATE_IDENTITY_SCOPE_KEY as symbol]: () => 'desktop-profile-a',
          [AI_AGENT_REGISTRY_KEY as symbol]: {
            list: vi.fn(async () => ({ instances: [instance('codex')], bindings: [] })),
            execute: vi.fn(),
          },
          [DESKTOP_BRIDGE_KEY as symbol]: { invoke: vi.fn(async () => ok({})) },
        },
      },
    });
    wrappers.push(wrapper);
    return { wrapper, memory };
  }

  async function openMemory(wrapper: VueWrapper) {
    await flushPromises();
    // Expand the "Manage … memory sources" toggle if present.
    const manage = wrapper.find('[data-testid="ai-memory-settings"] button[aria-expanded]');
    if (manage.exists()) {
      await manage.trigger('click');
      await flushPromises();
    }
    await flushPromises();
  }

  it('shows an empty state and an add entry when no service is configured', async () => {
    const { wrapper, memory } = mountWith([]);
    await openMemory(wrapper);
    expect(wrapper.find('[data-testid="ai-memory-services-empty"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="ai-memory-service-add"]').exists()).toBe(true);
    expect(memory.list).toHaveBeenCalled();
    // Opening settings never probes or binds.
    expect(memory.probe).not.toHaveBeenCalled();
    expect(memory.bind).not.toHaveBeenCalled();
  });

  it('shows the password placeholder instead of echoing a saved credential', async () => {
    const { wrapper } = mountWith([baseConfig]);
    await openMemory(wrapper);
    await wrapper.get(`[data-testid="ai-memory-service-edit-${configId}"]`).trigger('click');
    await flushPromises();
    const input = wrapper.get('[data-testid="ai-memory-service-credential"]');
    expect(input.attributes('type')).toBe('password');
    expect(input.attributes('placeholder')).toBe('Saved');
    expect((input.element as HTMLInputElement).value).toBe('');
    expect(wrapper.html()).not.toContain('super-secret-token');
  });

  it('requires confirming the destination before verifying and binds only after verification', async () => {
    const { wrapper, memory } = mountWith([baseConfig]);
    await openMemory(wrapper);
    await wrapper.get(`[data-testid="ai-memory-service-edit-${configId}"]`).trigger('click');
    await flushPromises();
    confirmMock.mockResolvedValueOnce(false);
    await wrapper.get('[data-testid="ai-memory-service-verify"]').trigger('click');
    await flushPromises();
    expect(memory.probe).not.toHaveBeenCalled();
    confirmMock.mockResolvedValueOnce(true);
    await wrapper.get('[data-testid="ai-memory-service-verify"]').trigger('click');
    await flushPromises();
    expect(memory.probe).toHaveBeenCalledTimes(1);
    expect(memory.bind).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="ai-memory-service-bind-verified"]').exists()).toBe(true);
  });

  it('surfaces the concrete missing capability when verification fails', async () => {
    const { wrapper, memory } = mountWith([baseConfig]);
    memory.probe.mockResolvedValueOnce({
      status: 'ok',
      value: { status: 'failed', reason: 'tool_missing', missingCapabilities: ['remember'] },
    } as never);
    await openMemory(wrapper);
    await wrapper.get(`[data-testid="ai-memory-service-edit-${configId}"]`).trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="ai-memory-service-verify"]').trigger('click');
    await flushPromises();
    const error = wrapper.get('[data-testid="ai-memory-service-probe-error"]');
    expect(error.text()).toContain('Write');
  });

  it('does not offer a write entry for a read-only service', async () => {
    const readOnly = {
      ...verifiedConfig,
      serviceId: 'external.notes',
      sourceId: 'external.notes.ro1d0nly',
      toolMap: readOnlyDescription.toolMap,
    };
    const { wrapper } = mountWith([readOnly], [readOnlyDescription]);
    await openMemory(wrapper);
    expect(wrapper.find('[data-testid="ai-memory-service-bind-verified"]').exists()).toBe(false);
    // Bound read-only state also has no default-write badge.
    const bound = mountWith([readOnly], [readOnlyDescription]);
    bound.memory.discover.mockResolvedValueOnce({
      status: 'ok',
      value: {
        sources: [],
        bindings: [
          {
            agentInstanceId: 'codex',
            bindingId: 'b1',
            bindingVersion: 1,
            access: 'read',
            defaultWrite: false,
            sourceId: 'external.notes.ro1d0nly',
            displayName: 'Notes',
            state: 'active',
          },
        ],
      },
    } as never);
    await openMemory(bound.wrapper);
    expect(bound.wrapper.text()).not.toContain('Default write');
  });

  it('drops a stale verification reply after the Profile changes', async () => {
    const owner = ref('desktop-profile-a');
    const memory = {
      discover: vi.fn(async () => ({ status: 'ok', value: { sources: [], bindings: [] } })),
      list: vi.fn(async () => ({
        status: 'ok',
        value: { descriptions: [description], services: [baseConfig] },
      })),
      probe: vi.fn(async () => ({
        status: 'ok',
        value: {
          status: 'ok',
          capabilities: { search: true },
          tools: ['mnemosyne_recall'],
          destinationLabel: 'https://memory.example.test:8443',
          verifiedAt: 1,
        },
      })),
      save: vi.fn(),
      remove: vi.fn(),
      bind: vi.fn(),
      unbind: vi.fn(),
    };
    installSettingUiHost({ ...memory, serviceSettings: memory } as never);
    const wrapper = mount(AISettings, {
      global: {
        stubs: { teleport: true, DialogContent: { template: '<div><slot /></div>' } },
        plugins: [
          createI18n({ legacy: false, locale: 'en-US', messages: productionLocaleMessages }),
        ],
        provide: {
          [AI_CLIENT_KEY as symbol]: {
            listProviders: vi.fn(async () => ok([])),
            getProviderCatalog: vi.fn(async () => ok([])),
          },
          [AI_CONFIGURATION_REVISION_KEY as symbol]: ref(0),
          [SERVER_STATE_IDENTITY_SCOPE_KEY as symbol]: () => owner.value,
          [AI_AGENT_REGISTRY_KEY as symbol]: {
            list: vi.fn(async () => ({ instances: [instance('codex')], bindings: [] })),
            execute: vi.fn(),
          },
          [DESKTOP_BRIDGE_KEY as symbol]: { invoke: vi.fn(async () => ok({})) },
        },
      },
    });
    wrappers.push(wrapper);
    await openMemory(wrapper);
    await wrapper.get(`[data-testid="ai-memory-service-edit-${configId}"]`).trigger('click');
    await flushPromises();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    memory.probe.mockImplementationOnce(async () => {
      await gate;
      return {
        status: 'ok',
        value: {
          status: 'ok',
          capabilities: { search: true },
          tools: ['mnemosyne_recall'],
          destinationLabel: 'https://memory.example.test:8443',
          verifiedAt: 1,
        },
      };
    });
    await wrapper.get('[data-testid="ai-memory-service-verify"]').trigger('click');
    await flushPromises();
    owner.value = 'desktop-profile-b';
    await flushPromises();
    release();
    await flushPromises();
    expect(wrapper.find('[data-testid="ai-memory-service-verified"]').exists()).toBe(false);
  });
});
