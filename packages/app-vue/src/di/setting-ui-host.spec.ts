import { expect, it } from 'vitest';
import { createSettingUiHost } from './setting-ui-host';

it.each([false, true])('never offers the retired AI settings sections (%s)', (desktop) => {
  const settingUiHost = createSettingUiHost();
  const ids = settingUiHost.settingsSections
    .list({ desktopStartup: desktop, desktopPerformance: desktop, desktopUpdate: desktop })
    .map((section) => section.id);
  expect(ids).toContain('account');
  expect(ids.filter((id) => id === 'ai' || id.startsWith('ai-'))).toEqual([]);
  expect(ids.includes('mobile-pairing')).toBe(desktop);
  expect(ids.includes('performance')).toBe(desktop);
});
