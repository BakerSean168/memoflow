import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { provide } from 'vue';
import { expect, userEvent, within } from 'storybook/test';
import { PluginChannels, type ElectronBridge } from '@memoflow/desktop-contracts';
import type { PluginManagementSummary } from '@memoflow/plugin-contracts';
import { DESKTOP_BRIDGE_KEY } from '../../di/keys';
import PluginSettingsSection from './PluginSettingsSection.vue';

function plugin(
  id: string,
  name: string,
  state: PluginManagementSummary['state'],
): PluginManagementSummary {
  return {
    id,
    name,
    version: '0.1.0',
    state,
    imports: ['memoflow.context.read'],
    exports: [],
    grants: { imports: ['memoflow.context.read'], exports: [] },
    pages: [],
    pageEntries: [],
    cards: [],
  };
}
function renderSection(initial: PluginManagementSummary[], fail = false) {
  return () => ({
    components: { PluginSettingsSection },
    setup() {
      let plugins = structuredClone(initial);
      const bridge: ElectronBridge = {
        async invoke(channel: string, payload?: unknown) {
          const request = payload as {
            pluginId?: string;
            grants?: PluginManagementSummary['grants'];
          };
          if (channel === PluginChannels.MANAGEMENT_LIST)
            return { ok: true, plugins: structuredClone(plugins) };
          if (channel === PluginChannels.MANAGEMENT_INSTALL) {
            await new Promise((resolve) => setTimeout(resolve, 500));
            if (fail)
              return {
                ok: false,
                error: { code: 'INSTALL_FAILED', message: 'CHECKSUM_MISMATCH: ui/index.html' },
              };
            plugins.push(plugin('bodysense.body', 'BodySense', 'installed'));
          } else {
            const row = plugins.find((item) => item.id === request.pluginId);
            if (row && channel === PluginChannels.MANAGEMENT_ENABLE) row.state = 'enabled';
            if (row && channel === PluginChannels.MANAGEMENT_DISABLE) row.state = 'disabled';
            if (row && channel === PluginChannels.MANAGEMENT_GRANTS_WRITE && request.grants)
              row.grants = request.grants;
            if (channel === PluginChannels.MANAGEMENT_UNINSTALL)
              plugins = plugins.filter((item) => item.id !== request.pluginId);
          }
          return { ok: true };
        },
        on() {
          // The plugin manager only invokes the main process; it never listens.
          return () => {};
        },
        off() {
          // The plugin manager only invokes the main process; it never listens.
        },
      };
      provide(DESKTOP_BRIDGE_KEY, bridge);
      return {};
    },
    template: '<div class="max-w-3xl p-6"><PluginSettingsSection /></div>',
  });
}
const meta = {
  title: 'Business/Setting/PluginSettingsSection',
  component: PluginSettingsSection,
  parameters: { layout: 'padded' },
  tags: ['autodocs'],
} satisfies Meta<typeof PluginSettingsSection>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Empty: Story = { render: renderSection([]) };
export const Installed: Story = {
  render: renderSection([
    plugin('bodysense.body', 'BodySense', 'enabled'),
    plugin('demo.notes', 'Notes', 'disabled'),
  ]),
};
export const OfficialInstalled: Story = {
  render: renderSection([plugin('bodysense.body', 'BodySense', 'installed')]),
};
export const InstallFromOfficial: Story = {
  render: renderSection([]),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByTestId('plugin-install-bodysense.body'));
    await expect(canvas.getByTestId('plugin-install-bodysense.body')).toBeDisabled();
    await expect(await canvas.findByTestId('plugin-row-bodysense.body')).toBeVisible();
    await expect(canvas.getByTestId('plugin-install-bodysense.body')).toBeDisabled();
  },
};
export const InstallFailure: Story = {
  render: renderSection([], true),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByTestId('plugin-install-bodysense.body'));
    await expect(await canvas.findByRole('alert')).toHaveTextContent('CHECKSUM_MISMATCH');
    await expect(canvas.getByTestId('plugin-install-bodysense.body')).toBeEnabled();
  },
};
