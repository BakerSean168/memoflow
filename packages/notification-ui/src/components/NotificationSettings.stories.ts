import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { provide, ref } from 'vue';
import { ok } from '@memoflow/transport-contracts/result';
import { NOTIFICATION_SERVICE_KEY } from '@notification-ui-test-host/di/keys';
import NotificationSettings from './NotificationSettings.vue';

function renderPreferences(enabled = true) {
  return {
    components: { NotificationSettings },
    setup() {
      const preference = ref({
        globalChannels: { Desktop: enabled },
        workflowOverrides: {
          'task.general': { Desktop: false },
          'goal.general': { Desktop: true },
          'routine.general': { Desktop: true },
          'account.general': { Desktop: true },
          'system.general': { Desktop: true },
        },
      });
      provide(NOTIFICATION_SERVICE_KEY, {
        getPreferences: async () => ok(preference.value),
        updatePreferences: async (patch: {
          globalChannels?: Record<string, boolean>;
          workflowOverrides?: Record<string, Record<string, boolean>>;
        }) => {
          preference.value = {
            globalChannels: { ...preference.value.globalChannels, ...patch.globalChannels },
            workflowOverrides: {
              ...preference.value.workflowOverrides,
              ...patch.workflowOverrides,
            },
          };
          return ok(preference.value);
        },
      } as never);
    },
    template: '<div class="max-w-3xl"><NotificationSettings /></div>',
  };
}

const meta = {
  title: 'Business/Setting/NotificationSettings',
  component: NotificationSettings,
  tags: ['autodocs'],
  render: () => renderPreferences(),
} satisfies Meta<typeof NotificationSettings>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const DesktopDisabled: Story = { render: () => renderPreferences(false) };
