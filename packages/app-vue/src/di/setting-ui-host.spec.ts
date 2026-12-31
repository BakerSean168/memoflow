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

it('offers the Apps & Permissions group in the required order with one shared label', () => {
  const settingUiHost = createSettingUiHost();
  const sections = settingUiHost.settingsSections.list({
    desktopStartup: true,
    desktopPerformance: true,
    desktopUpdate: true,
    externalAgents: true,
  });
  const access = sections.filter((section) => section.group === 'access');
  expect(access.map((section) => section.id)).toEqual([
    'access-permissions',
    'access-apps',
    'access-mcp',
    'access-tokens',
    'access-activity',
  ]);
  expect(new Set(access.map((section) => section.labelKey)).size).toBe(5);
  expect(new Set(access.map((section) => section.groupLabelKey))).toEqual(
    new Set(['setting.categories.access']),
  );
  // The order values ascend and the entries sit between General and Account.
  const orders = access.map((section) => section.order);
  expect([...orders].sort((a, b) => a - b)).toEqual(orders);
  const notifications = sections.find((section) => section.id === 'notifications')!;
  const account = sections.find((section) => section.id === 'account')!;
  expect(orders[0]).toBeGreaterThan(notifications.order);
  expect(orders.at(-1)!).toBeLessThan(account.order);
  // Old account OAuth/token pages are not duplicated next to access-tokens.
  expect(sections.map((section) => section.id)).not.toContain('account-applications');
  expect(sections.map((section) => section.id)).not.toContain('account-tokens');
});

it('keeps access-tokens available only when the hosted external-agent service exists', () => {
  const settingUiHost = createSettingUiHost();
  const without = settingUiHost.settingsSections
    .list({ desktopStartup: false, desktopPerformance: false, desktopUpdate: false })
    .map((section) => section.id);
  expect(without).toContain('access-permissions');
  expect(without).toContain('access-apps');
  expect(without).toContain('access-mcp');
  expect(without).toContain('access-activity');
  expect(without).not.toContain('access-tokens');
});
