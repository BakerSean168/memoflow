import { defineComponent, h, type Component } from 'vue';
import { createI18n } from 'vue-i18n';
import account from '@account-ui-test-host/locales/en-US/account';
import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import { SETTINGS_SECTION_NAVIGATION_KEY } from '@memoflow/ui-host-contracts';
import { AUTH_SERVICE_KEY, EXTERNAL_AGENT_SERVICE_KEY } from '@account-ui-test-host/di/keys';
import AccountSettingsSection from './AccountSettingsSection.vue';
import AccountProfileSettingsSection from './AccountProfileSettingsSection.vue';
import AccountDevicesSettingsSection from './AccountDevicesSettingsSection.vue';
import AccountApplicationsSettingsSection from './AccountApplicationsSettingsSection.vue';
import AccountTokensSettingsSection from './AccountTokensSettingsSection.vue';

const AccountCompositionStub = defineComponent({
  name: 'AccountSettingsComposition',
  setup(_, { slots }) {
    return () =>
      h('div', { 'data-testid': 'account-composition-stub' }, [
        slots.password?.(),
        slots.connections?.(),
      ]);
  },
});

const CloudPasswordStub = defineComponent({
  name: 'CloudPasswordSection',
  setup() {
    return () => h('div', { 'data-testid': 'cloud-password-stub' });
  },
});

function mountSection(authService?: object, external = false) {
  return mount(AccountSettingsSection, {
    global: {
      plugins: [createI18n({ legacy: false, locale: 'en-US', messages: { 'en-US': { account } } })],
      provide: {
        ...(authService ? { [AUTH_SERVICE_KEY as symbol]: authService } : {}),
        ...(external ? { [EXTERNAL_AGENT_SERVICE_KEY as symbol]: {} } : {}),
      },
      stubs: {
        AccountSettingsComposition: AccountCompositionStub,
        CloudPasswordSection: CloudPasswordStub,
        ExternalAgentConnectionsSection: {
          props: { summary: Boolean },
          emits: ['open'],
          setup(_, { expose }) {
            expose({ focus: () => undefined });
          },
          template: `<button v-if="summary" data-testid="account-connections-open" @click="$emit('open', 'tokens')">Apps</button><div v-else data-testid="external-agent-stub" />`,
        },
      },
    },
  });
}

describe('AccountSettingsSection capability gating', () => {
  it('keeps app management off the overview and restores it after returning from the subpage', async () => {
    const wrapper = mountSection({}, true);
    await flushPromises();
    expect(wrapper.find('[data-testid="external-agent-stub"]').exists()).toBe(false);
    await wrapper.get('[data-testid="account-connections-open"]').trigger('click');
    expect(wrapper.find('[data-testid="account-connections-page"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="external-agent-stub"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="account-composition-stub"]').exists()).toBe(false);
    await wrapper.get('[data-testid="account-connections-back"]').trigger('click');
    expect(wrapper.find('[data-testid="account-connections-page"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="account-composition-stub"]').exists()).toBe(true);
    await flushPromises();
    wrapper.unmount();
  });

  it('renders the account owner section without requiring the cloud password capability', async () => {
    const wrapper = mountSection();
    await flushPromises();

    expect(wrapper.get('[data-testid="account-settings-section"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="cloud-password-stub"]').exists()).toBe(false);
  });

  it('mounts cloud password controls only when the host provides AuthService', async () => {
    const wrapper = mountSection({});
    await flushPromises();

    expect(wrapper.find('[data-testid="cloud-password-stub"]').exists()).toBe(true);
  });
});

const AccountCompositionProbeStub = defineComponent({
  name: 'AccountSettingsComposition',
  props: ['page'],
  emits: ['update:page'],
  setup(props, { emit }) {
    return () =>
      h('div', { 'data-testid': 'account-composition-stub' }, [
        h('span', { 'data-testid': 'account-composition-page' }, props.page),
        h('button', {
          'data-testid': 'emit-overview',
          onClick: () => emit('update:page', 'overview'),
        }),
        h('button', {
          'data-testid': 'emit-devices',
          onClick: () => emit('update:page', 'devices'),
        }),
      ]);
  },
});

const ExternalAgentStub = defineComponent({
  name: 'ExternalAgentConnectionsSection',
  setup() {
    return () => h('div', { 'data-testid': 'external-agent-stub' });
  },
});

function mountWrapped(
  section: Component,
  navigation: { navigate(id: string): void },
  external = false,
) {
  return mount(section, {
    global: {
      plugins: [createI18n({ legacy: false, locale: 'en-US', messages: { 'en-US': { account } } })],
      provide: {
        [SETTINGS_SECTION_NAVIGATION_KEY as symbol]: navigation,
        ...(external ? { [EXTERNAL_AGENT_SERVICE_KEY as symbol]: {} } : {}),
      },
      stubs: {
        AccountSettingsComposition: AccountCompositionProbeStub,
        CloudPasswordSection: CloudPasswordStub,
        ExternalAgentConnectionsSection: ExternalAgentStub,
      },
    },
  });
}

describe('Account settings section wrappers', () => {
  it('routes the overview subpage navigation through the injected Settings navigation seam', async () => {
    const calls: string[] = [];
    const wrapper = mountWrapped(
      AccountProfileSettingsSection,
      { navigate: (id) => calls.push(id) },
      true,
    );
    await flushPromises();
    expect(wrapper.get('[data-testid="account-composition-page"]').text()).toBe('overview');
    await wrapper.get('[data-testid="emit-devices"]').trigger('click');
    await flushPromises();
    expect(calls).toEqual(['account-devices']);
    wrapper.unmount();
  });

  it('opens the devices section on its devices page and returns to the account overview', async () => {
    const calls: string[] = [];
    const wrapper = mountWrapped(AccountDevicesSettingsSection, {
      navigate: (id) => calls.push(id),
    });
    await flushPromises();
    expect(wrapper.get('[data-testid="account-composition-page"]').text()).toBe('devices');
    await wrapper.get('[data-testid="emit-overview"]').trigger('click');
    await flushPromises();
    expect(calls).toEqual(['account']);
    wrapper.unmount();
  });

  it('mounts applications and tokens as standalone connections pages without the back control', async () => {
    for (const section of [AccountApplicationsSettingsSection, AccountTokensSettingsSection]) {
      const wrapper = mountWrapped(section, { navigate: () => undefined }, true);
      await flushPromises();
      expect(wrapper.find('[data-testid="account-connections-page"]').exists()).toBe(true);
      expect(wrapper.find('[data-testid="account-connections-back"]').exists()).toBe(false);
      wrapper.unmount();
    }
  });
});
