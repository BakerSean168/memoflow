import { defineComponent, h, shallowRef } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import type { T3Auth, T3Provider, T3RegistryAgent } from '@memoflow/ai-client';
import { T3_CLIENT_KEY } from '../ai-ui-host';
import T3Providers from './T3Providers.vue';

// The shadcn Dialog teleports its content to <body>. Render its slots inline so
// the search form stays inside the mounted wrapper and can be driven by VTU.
const inlineStub = (name: string) =>
  defineComponent({
    name,
    setup(_props, { slots }) {
      return () => h('div', slots.default?.() ?? []);
    },
  });
const dialogStubs = {
  Dialog: inlineStub('Dialog'),
  DialogContent: inlineStub('DialogContent'),
  DialogTitle: inlineStub('DialogTitle'),
  DialogDescription: inlineStub('DialogDescription'),
};

function provider(overrides: Partial<T3Provider> = {}): T3Provider {
  return {
    instanceId: 'inst-1',
    driver: 'acp',
    auth: 'none',
    enabled: true,
    installed: true,
    canAuthenticate: false,
    canInstall: false,
    status: 'ready',
    models: [],
    ...overrides,
  };
}

function authState(overrides: Partial<T3Auth> = {}): T3Auth {
  return {
    instanceId: 'inst-1',
    phase: 'waiting',
    flowId: null,
    message: 'waiting',
    authorizationUrl: null,
    methods: [],
    ...overrides,
  };
}

function createClient(
  options: {
    profileId?: string;
    providers?: T3Provider[];
    agents?: T3RegistryAgent[];
    auth?: T3Auth;
  } = {},
) {
  const profileId = options.profileId ?? 'profile-a';
  const agents = options.agents ?? [];
  const auth = options.auth ?? authState();
  const stop = vi.fn();
  const onAuth = vi.fn(() => vi.fn());
  const onInstallation = vi.fn(() => vi.fn());
  const providersMock = vi.fn(async () => options.providers ?? []);
  const setup = vi.fn(async (input: Record<string, unknown>) => {
    switch (input.operation) {
      case 'search':
        return { agents };
      case 'install':
        return { phase: 'downloading', operationId: 'op', downloadedBytes: 5, totalBytes: 10 };
      case 'cancelInstall':
        return { phase: 'cancelled', operationId: null };
      case 'registry':
        return { instanceId: 'registered-instance' };
      case 'login':
        return auth;
      default:
        return {};
    }
  });
  return {
    stop,
    client: {
      onAuth,
      onInstallation,
      onProviders: vi.fn(() => stop),
      profileId,
      providers: providersMock,
      setup,
    },
    providersMock,
    setup,
  };
}

type MockClient = ReturnType<typeof createClient>['client'];

function mountProviders(client: MockClient) {
  const connection = shallowRef<MockClient | null>(client);
  const view = mount(T3Providers, {
    global: {
      provide: { [T3_CLIENT_KEY as symbol]: connection },
      stubs: dialogStubs,
    },
  });
  return { view, connection };
}

function buttonByText(view: VueWrapper, text: string) {
  const found = view.findAll('button').find((candidate) => candidate.text().trim() === text);
  if (!found) throw new Error(`button "${text}" not found`);
  return found;
}

describe('T3Providers', () => {
  it('searches the registry and renders the found agents', async () => {
    const agents: T3RegistryAgent[] = [
      { id: 'codex', name: 'Codex Agent', description: 'coding agent', version: '1.0.0' },
    ];
    const client = createClient({ agents });
    const { view } = mountProviders(client.client);
    await flushPromises();

    await view.get('input[placeholder="搜索代理"]').setValue('codex');
    await view.get('form').trigger('submit');
    await flushPromises();

    expect(client.setup).toHaveBeenCalledWith({ operation: 'search', query: 'codex' });
    expect(view.text()).toContain('Codex Agent');
    await buttonByText(view, '安装并添加').trigger('click');
    await flushPromises();
    expect(client.setup).toHaveBeenCalledWith({
      operation: 'registry',
      agentId: 'codex',
      query: 'codex',
    });
    expect(client.setup).toHaveBeenCalledWith({
      operation: 'refresh',
      instanceId: 'registered-instance',
    });
    view.unmount();
  });

  it('installs an uninstalled provider and reloads the list', async () => {
    const client = createClient({
      providers: [
        provider({
          instanceId: 'inst-install',
          displayName: 'Installable',
          installed: false,
          canInstall: true,
        }),
      ],
    });
    const { view } = mountProviders(client.client);
    await flushPromises();

    await buttonByText(view, '安装').trigger('click');
    await flushPromises();

    expect(client.setup).toHaveBeenCalledWith({ operation: 'install', instanceId: 'inst-install' });
    expect(client.client.onInstallation).toHaveBeenCalledWith(
      'inst-install',
      expect.any(Function),
      expect.any(Function),
    );
    expect(view.get('progress').attributes('value')).toBe('5');
    await buttonByText(view, '取消安装').trigger('click');
    await flushPromises();
    expect(client.setup).toHaveBeenCalledWith({
      operation: 'cancelInstall',
      instanceId: 'inst-install',
      operationId: 'op',
    });
    expect(client.providersMock).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it('starts login for an authenticatable provider and shows the auth state', async () => {
    const client = createClient({
      providers: [provider({ instanceId: 'inst-auth', canAuthenticate: true })],
      auth: authState({
        instanceId: 'inst-auth',
        phase: 'waiting',
        authorizationUrl: 'https://example.com/auth',
      }),
    });
    const { view } = mountProviders(client.client);
    await flushPromises();

    await buttonByText(view, '登录').trigger('click');
    await flushPromises();

    expect(client.setup).toHaveBeenCalledWith({ operation: 'login', instanceId: 'inst-auth' });
    expect(client.client.onAuth).toHaveBeenCalledWith(
      'inst-auth',
      expect.any(Function),
      expect.any(Function),
    );
    expect(view.get('article[role="status"]').text()).toContain('https://example.com/auth');
    view.unmount();
  });

  it('unbinds the previous profile client when the injected profile changes', async () => {
    const first = createClient({
      profileId: 'profile-a',
      providers: [provider({ instanceId: 'inst-a', displayName: 'Provider A' })],
    });
    const second = createClient({
      profileId: 'profile-b',
      providers: [provider({ instanceId: 'inst-b', displayName: 'Provider B' })],
    });
    const { view, connection } = mountProviders(first.client);
    await flushPromises();
    expect(view.text()).toContain('Provider A');
    const firstCalls = first.providersMock.mock.calls.length;

    connection.value = second.client;
    await flushPromises();

    expect(first.stop).toHaveBeenCalledOnce();
    expect(second.providersMock).toHaveBeenCalled();
    expect(view.text()).toContain('Provider B');
    expect(view.text()).not.toContain('Provider A');
    expect(first.providersMock).toHaveBeenCalledTimes(firstCalls);
    view.unmount();
  });
});
