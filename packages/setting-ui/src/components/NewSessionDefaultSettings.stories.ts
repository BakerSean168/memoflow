import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { onBeforeUnmount } from 'vue';
import { userEvent, within } from 'storybook/test';
import type { AgentInstance, AgentInstanceModelBinding } from '@memoflow/ai-contracts';
import { useSettingUiHost } from '../setting-ui-host';
import NewSessionDefaultSettings from './NewSessionDefaultSettings.vue';

const now = Date.now();

const instance: AgentInstance = {
  instanceId: 'codex-main',
  driver: 'codex',
  name: 'MemoFlow Assistant',
  accentColor: '#6469da',
  enabled: true,
  revision: 2,
  createdAt: now - 86_400_000,
  updatedAt: now - 3_600_000,
} as AgentInstance;

const binding: AgentInstanceModelBinding = {
  instanceId: 'codex-main',
  connectionId: 'provider-demo-1',
  modelId: 'claude-sonnet-4.5',
};

const selection = {
  runtimeKind: 'builtin' as const,
  agentInstanceId: 'codex-main',
  modelKey: 'agent:codex-main::provider-demo-1::claude-sonnet-4.5',
  reasoningEffort: 'medium',
  permissionMode: 'approval-required' as const,
};

/**
 * `NewSessionDefaultSettings` reads persisted Composer memory through the host
 * AI facade. Storybook installs the host without a live AI client, so the story
 * supplies the two memory reads it needs and restores the facade on unmount.
 */
function usePreviewAiFacade(options: { selection?: typeof selection; savedDefault?: boolean }) {
  // The host is resolved inside the story setup so it binds to the Storybook
  // app scope (#1677 决策 2).
  const settingHost = useSettingUiHost();
  const original = settingHost.useAiFacade;
  settingHost.useAiFacade = (() => ({
    loadProviders: async () => [],
    invalidateConfiguration: () => undefined,
    composerDefaults: {
      readNewSessionDefault: () => ({
        enabled: options.savedDefault === true && Boolean(options.selection),
        selection: options.selection ?? null,
      }),
      writeNewSessionDefault: () => undefined,
      readStickySelection: () => options.selection ?? null,
    },
  })) as never;
  onBeforeUnmount(() => {
    settingHost.useAiFacade = original;
  });
}

function renderSettings(
  options: {
    selection?: typeof selection;
    instances?: AgentInstance[];
    savedDefault?: boolean;
  } = {},
) {
  return {
    components: { NewSessionDefaultSettings },
    setup() {
      usePreviewAiFacade(options);
      return {
        instances: options.instances ?? [instance],
        bindings: options.selection ? [binding] : [],
      };
    },
    template:
      '<div style="max-width: 760px"><NewSessionDefaultSettings :instances="instances" :bindings="bindings" /></div>',
  };
}

const meta = {
  title: 'Business/Setting/NewSessionDefaultSettings',
  component: NewSessionDefaultSettings,
  tags: ['autodocs'],
  parameters: { layout: 'padded' },
  args: {
    instances: [instance],
    bindings: [binding],
  },
} satisfies Meta<typeof NewSessionDefaultSettings>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Collapsed: Story = {
  render: () => renderSettings(),
};

export const ExpandedWithSelection: Story = {
  render: () => renderSettings({ selection }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByTestId('ai-new-session-default-toggle'));
  },
};

export const SavedDefault: Story = {
  render: () => renderSettings({ selection, savedDefault: true }),
};

export const NoAgents: Story = {
  render: () => renderSettings({ instances: [] }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByTestId('ai-new-session-default-toggle'));
  },
};
