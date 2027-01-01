import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { describe, expect, it, vi } from 'vitest';
import { defineComponent, h } from 'vue';
import { SETTINGS_SECTION_NAVIGATION_KEY } from '@memoflow/ui-host-contracts';
import { SETTING_UI_HOST_KEY } from '../setting-ui-host';
import { createSettingUiHost } from '@setting-ui-test-host/di/setting-ui-host';
import enSetting from '@setting-ui-test-host/locales/en-US/setting';
import AccessPermissionsSection from './AccessPermissionsSection.vue';
import AccessMcpServiceSection from './AccessMcpServiceSection.vue';
import AccessActivitySection from './AccessActivitySection.vue';
import AccessConnectedAppsSection from './AccessConnectedAppsSection.vue';

const confirmMock = vi.hoisted(() => vi.fn(async () => true));

vi.mock('@memoflow/ui-vue-shadcn', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@memoflow/ui-vue-shadcn')>()),
  useConfirm: confirmMock,
}));

function createTestI18n() {
  return createI18n({
    legacy: false,
    locale: 'en-US',
    messages: { 'en-US': { setting: enSetting } },
  });
}

function makeOverview(overrides: Record<string, unknown> = {}) {
  return {
    applications: [],
    defaultBuiltInMode: null,
    newBuiltInDefault: 'auto',
    revision: 1,
    policyScope: 'profile',
    localOnly: true,
    ...overrides,
  };
}

function mountSection(component: object, port: unknown, provide: Record<symbol, unknown> = {}) {
  const settingHost = createSettingUiHost();
  return mount(component as never, {
    global: {
      plugins: [createTestI18n()],
      provide: {
        [SETTING_UI_HOST_KEY as symbol]: settingHost,
        [settingHost.AI_LOCAL_AGENT_KEY as symbol]: port,
        ...provide,
      },
      stubs: {
        SettingsSection: defineComponent({
          props: ['title', 'description', 'testId'],
          setup(props, { slots }) {
            return () =>
              h('section', { 'data-testid': props.testId }, [
                h('h2', props.title),
                h('p', props.description),
                slots.default?.(),
              ]);
          },
        }),
        SettingsObjectCard: defineComponent({
          setup(_, { slots }) {
            return () => h('div', { 'data-testid': 'object-card' }, slots.default?.());
          },
        }),
        SettingsStatusBlock: defineComponent({
          props: ['kind', 'title', 'description', 'testId'],
          setup(props, { slots }) {
            return () =>
              h('div', { 'data-testid': props.testId, 'data-kind': props.kind }, [
                h('span', props.title ?? ''),
                h('span', props.description ?? ''),
                slots.actions?.(),
              ]);
          },
        }),
        SettingsPropertyRow: defineComponent({
          props: ['label'],
          setup(props, { slots }) {
            return () => h('div', [h('dt', props.label), h('dd', slots.default?.())]);
          },
        }),
      },
    },
  });
}

describe('AccessPermissionsSection', () => {
  it('shows the three tiers, the effective default and the profile scope', async () => {
    const port = {
      permissions: vi.fn(async () => ({})),
      getAccessOverview: vi.fn(async () => makeOverview()),
    };
    const wrapper = mountSection(AccessPermissionsSection, port);
    await flushPromises();
    expect(wrapper.find('[data-testid="access-permissions-mode-read-only"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="access-permissions-mode-auto"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="access-permissions-mode-full-access"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="access-permissions-effective"]').text()).toContain('Auto');
    expect(wrapper.get('[data-testid="access-permissions-scope"]').text()).toContain('Profile');
    wrapper.unmount();
  });

  it('writes the default through the trusted command and reloads the overview', async () => {
    const port = {
      permissions: vi.fn(async () => ({})),
      getAccessOverview: vi
        .fn()
        .mockResolvedValueOnce(makeOverview())
        .mockResolvedValueOnce(makeOverview({ defaultBuiltInMode: 'read-only', revision: 2 })),
    };
    const wrapper = mountSection(AccessPermissionsSection, port);
    await flushPromises();
    const readOnly = wrapper.get('[data-testid="access-permissions-mode-read-only"]');
    await readOnly.trigger('click');
    await flushPromises();
    expect(port.permissions).toHaveBeenCalledWith({
      action: 'default_access',
      mode: 'read-only',
      expectedRevision: 1,
    });
    expect(wrapper.get('[data-testid="access-permissions-effective"]').text()).toContain('Read');
    wrapper.unmount();
  });

  it('requires a second confirmation before saving full access and keeps the old tier on cancel', async () => {
    confirmMock.mockResolvedValueOnce(false);
    const port = {
      permissions: vi.fn(async () => ({})),
      getAccessOverview: vi.fn(async () => makeOverview()),
    };
    const wrapper = mountSection(AccessPermissionsSection, port);
    await flushPromises();
    await wrapper.get('[data-testid="access-permissions-mode-full-access"]').trigger('click');
    await flushPromises();
    expect(confirmMock).toHaveBeenCalled();
    expect(port.permissions).not.toHaveBeenCalled();
    expect(wrapper.get('[data-testid="access-permissions-effective"]').text()).toContain('Auto');
    wrapper.unmount();
  });

  it('explains the conflict and refreshes when the revision changed elsewhere', async () => {
    let calls = 0;
    const port = {
      permissions: vi.fn(async () => {
        throw Object.assign(new Error('conflict'), { code: 'CONFLICT' });
      }),
      getAccessOverview: vi.fn(async () => {
        calls += 1;
        return makeOverview();
      }),
    };
    const wrapper = mountSection(AccessPermissionsSection, port);
    await flushPromises();
    await wrapper.get('[data-testid="access-permissions-mode-read-only"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="access-permissions-error"]').text()).toContain('changed');
    expect(calls).toBe(1);
    wrapper.unmount();
  });

  it('keeps no fake control when the host has no local agent port', async () => {
    const wrapper = mountSection(AccessPermissionsSection, undefined);
    await flushPromises();
    expect(wrapper.find('[data-testid="access-permissions-unavailable"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="access-permissions-mode-auto"]').exists()).toBe(false);
    wrapper.unmount();
  });
});

describe('AccessMcpServiceSection', () => {
  it('shows the real service state, endpoint and the single external-business switch', async () => {
    const port = {
      getMcpServiceState: vi.fn(async () => ({
        serviceState: 'ready',
        endpoint: { url: 'http://127.0.0.1:4123/mcp', discoveryPath: '/demo.json' },
        externalBusinessAllowed: true,
      })),
      setMcpServiceSettings: vi.fn(async (settings: { externalBusinessAllowed: boolean }) => ({
        serviceState: 'ready',
        endpoint: { url: 'http://127.0.0.1:4123/mcp', discoveryPath: '/demo.json' },
        externalBusinessAllowed: settings.externalBusinessAllowed,
      })),
    };
    const wrapper = mountSection(AccessMcpServiceSection, port);
    await flushPromises();
    expect(wrapper.text()).toContain('http://127.0.0.1:4123/mcp');
    expect(wrapper.find('[data-testid="access-mcp-allow-switch"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="access-mcp-state"]').text()).toBe('Running');
    wrapper.unmount();
  });

  it('renders the unsupported note instead of fake controls when the host cannot change the switch', async () => {
    const port = {
      getMcpServiceState: vi.fn(async () => ({
        serviceState: 'stopped',
        endpoint: null,
        externalBusinessAllowed: false,
      })),
    };
    const wrapper = mountSection(AccessMcpServiceSection, port);
    await flushPromises();
    expect(wrapper.find('[data-testid="access-mcp-allow-switch"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('does not support this switch');
    wrapper.unmount();
  });
});

describe('AccessActivitySection', () => {
  it('shows decisions, execution state and navigates from a denied row to the owning setting', async () => {
    const navigate = vi.fn();
    const port = {
      listPermissionAudit: vi.fn(async () => [
        {
          id: 'a1',
          occurredAt: Date.now(),
          agentId: 'agent-demo',
          conversationId: 'c1',
          operationId: 'note.delete',
          object: 'note',
          action: 'delete',
          decision: 'deny',
          decidedBy: 'preset',
          accessMode: 'read-only',
          ruleId: null,
          execution: 'not_started',
        },
      ]),
    };
    const wrapper = mountSection(AccessActivitySection, port, {
      [SETTINGS_SECTION_NAVIGATION_KEY as symbol]: { navigate },
    });
    await flushPromises();
    expect(wrapper.text()).toContain('note.delete');
    expect(wrapper.text()).toContain('Denied');
    expect(wrapper.text()).toContain('Not submitted');
    await wrapper.get('[data-testid="access-activity-locate"]').trigger('click');
    expect(navigate).toHaveBeenCalledWith('access-permissions');
    wrapper.unmount();
  });
});

describe('AccessConnectedAppsSection', () => {
  it('lists built-in and outside-session apps without merging same-name hosted clients', async () => {
    const port = {
      permissions: vi.fn(async () => ({})),
      getAccessOverview: vi.fn(async () =>
        makeOverview({
          applications: [
            {
              applicationId: 't3:agent-demo',
              source: 'built-in',
              name: 'Claude Desktop',
              mode: null,
              effectiveMode: 'auto',
              revoked: false,
              adjustable: true,
              lastAccessedAt: Date.now(),
              expiresAt: null,
            },
            {
              applicationId: 't3-session:session-1',
              source: 'external-session',
              name: 't3-session:session-1',
              mode: 'read-only',
              effectiveMode: 'read-only',
              revoked: false,
              adjustable: true,
              lastAccessedAt: null,
              expiresAt: null,
            },
          ],
        }),
      ),
    };
    const external = {
      capabilities: async () => ({
        ok: true,
        data: { oauth: true, patWriteScopes: [], oauthWriteScopes: [] },
      }),
      listConnections: async () => ({
        ok: true,
        data: [
          {
            id: 'hosted-1',
            clientId: 'client-1',
            name: 'Claude Desktop',
            scopes: ['goals:read'],
            createdAt: '2026-09-01T00:00:00.000Z',
            expiresAt: '2027-09-01T00:00:00.000Z',
            revokedAt: null,
            lastUsedAt: null,
          },
        ],
      }),
      listPats: async () => ({ ok: true, data: [] }),
    };
    const settingHost = createSettingUiHost();
    const wrapper = mountSection(AccessConnectedAppsSection, port, {
      [settingHost.EXTERNAL_AGENT_SERVICE_KEY as symbol]: external,
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="access-connected-app-t3:agent-demo"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="access-connected-app-t3-session:session-1"]').exists()).toBe(
      true,
    );
    expect(wrapper.find('[data-testid="access-connected-app-hosted-1"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-testid="access-connected-apps-hosted-note"]')).toHaveLength(1);
    wrapper.unmount();
  });

  it('writes an application grant when an adjustable row changes tier', async () => {
    const port = {
      permissions: vi.fn(async () => ({})),
      getAccessOverview: vi.fn(async () =>
        makeOverview({
          applications: [
            {
              applicationId: 't3:agent-demo',
              source: 'built-in',
              name: 'Demo Agent',
              mode: null,
              effectiveMode: 'auto',
              revoked: false,
              adjustable: true,
              lastAccessedAt: null,
              expiresAt: null,
            },
          ],
        }),
      ),
    };
    const wrapper = mountSection(AccessConnectedAppsSection, port);
    await flushPromises();
    const radios = wrapper.findAll(
      '[data-testid="access-connected-app-t3:agent-demo"] [role="radio"]',
    );
    await radios[0]!.trigger('click');
    await flushPromises();
    expect(port.permissions).toHaveBeenCalledWith({
      action: 'application_access',
      applicationId: 't3:agent-demo',
      mode: 'read-only',
      expectedRevision: 1,
    });
    wrapper.unmount();
  });
});
