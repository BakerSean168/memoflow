import { expect, it } from 'vitest';
import { settingUiHost } from '@memoflow/setting-ui/host';
import { installSettingUiHost } from './setting-ui-host';
it.each([false, true])('only offers native T3 settings when enabled (%s)', (desktop) => {
  installSettingUiHost(desktop);
  const ids = settingUiHost.settingsSections
    .list({ desktopStartup: desktop, desktopUpdate: desktop, aiLocalAgent: true })
    .map((section) => section.id);
  expect(ids).toContain('account');
  expect(ids.filter((id) => id === 'ai' || id.startsWith('ai-'))).toEqual(
    desktop ? ['ai', 'ai-tools'] : [],
  );
});
