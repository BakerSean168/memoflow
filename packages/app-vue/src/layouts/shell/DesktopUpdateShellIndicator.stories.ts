import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { provide } from 'vue';
import { ok, fail, ResultCode } from '@memoflow/transport-contracts/result';
import type { DesktopUpdateSnapshotDTO } from '@memoflow/desktop-contracts';
import type { DesktopUpdateService } from '../../di/types';
import { DESKTOP_UPDATE_SERVICE_KEY } from '../../di/keys';
import DesktopUpdateShellIndicator from './DesktopUpdateShellIndicator.vue';

const release = {
  version: '1.3.0',
  channel: 'stable' as const,
  publishedAt: null,
  releaseNotes: null,
  releaseNotesUrl: null,
};
function renderIndicator(ready: boolean) {
  const snapshot: DesktopUpdateSnapshotDTO = {
    currentVersion: '1.2.0',
    channel: 'stable',
    owner: 'memoflow-direct',
    capabilities: {
      canCheck: true,
      canBackgroundCheck: true,
      canDownload: true,
      canSelfInstall: true,
      canAutoDownload: true,
      installAuthority: 'memoflow',
    },
    state: { type: ready ? 'ready' : 'preparing', intent: 'background', release },
  };
  const service: DesktopUpdateService = {
    getSnapshot: async () => ok(snapshot),
    check: async () => ok(snapshot),
    restartAndInstall: async () => ok(snapshot),
    getDiagnostics: async () => fail({ code: ResultCode.INTERNAL_ERROR, message: 'Story fixture' }),
    subscribe: () => () => undefined,
  };
  return {
    components: { DesktopUpdateShellIndicator },
    setup() {
      provide(DESKTOP_UPDATE_SERVICE_KEY, service);
    },
    template: '<div class="flex items-center p-4"><DesktopUpdateShellIndicator /></div>',
  };
}
const meta = {
  title: 'Business/AppVue/DesktopUpdateShellIndicator',
  component: DesktopUpdateShellIndicator,
  render: () => renderIndicator(false),
} satisfies Meta<typeof DesktopUpdateShellIndicator>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Background: Story = {};
export const Ready: Story = { render: () => renderIndicator(true) };
