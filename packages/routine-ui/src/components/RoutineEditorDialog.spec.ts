import { DOMWrapper, flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  RoutineDefinitionDto,
  RoutineProfileDto,
  RoutineTriggerDto,
} from '@memoflow/routine-contracts';
import { RoutineTriggerSchema } from '@memoflow/routine-contracts';
import { requireTimeZoneId, requireYmd } from '@memoflow/shared-primitives';

import { createDefaultUserPreferenceProfile } from '@memoflow/setting-contracts';
import { productionLocaleMessages } from '@routine-ui-test-host/locales/production-messages';
import {
  getProductTodayYmd,
  setProductTimePreferences,
} from '@routine-ui-test-host/shared/utils/product-time';
const confirmMock = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@memoflow/ui-vue-shadcn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@memoflow/ui-vue-shadcn')>();
  return { ...actual, useConfirm: confirmMock };
});

import RoutineEditorDialog from './RoutineEditorDialog.vue';

const wallClock: RoutineTriggerDto = {
  type: 'WallClock',
  timingOwner: 'scheduler',
  localTime: '07:45',
  timeZone: requireTimeZoneId('America/New_York'),
  recurrence: {
    startDate: requireYmd('2026-10-15'),
    frequency: 'daily',
    interval: 1,
    byWeekday: [],
    count: null,
    until: null,
  },
};
const wrappers: ReturnType<typeof mount>[] = [];

beforeEach(() => {
  confirmMock.mockReset();
  confirmMock.mockResolvedValue(true);
});

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
  setProductTimePreferences(createDefaultUserPreferenceProfile());
  vi.restoreAllMocks();
});

function element(selector: string) {
  return new DOMWrapper(document.querySelector(selector)!);
}
function testId(id: string) {
  return element(`[data-testid="${id}"]`);
}

async function openEditor(
  trigger?: RoutineTriggerDto,
  saving = false,
  locale = 'en-US',
  profiles: RoutineProfileDto[] = [],
  membershipProfileIds: string[] = [],
) {
  vi.spyOn(Intl, 'supportedValuesOf').mockReturnValue(['Asia/Tokyo', 'America/New_York']);
  const profile = createDefaultUserPreferenceProfile();
  setProductTimePreferences({
    ...profile,
    regional: { ...profile.regional, timeZone: 'Asia/Shanghai' },
  });
  const routine: RoutineDefinitionDto | null = trigger
    ? {
        id: 'routine-1',
        name: 'Morning',
        description: null,
        enabled: true,
        trigger,
        version: 1,
        createdAt: '2026-10-01T00:00:00.000Z',
        updatedAt: '2026-10-01T00:00:00.000Z',
      }
    : null;
  const wrapper = mount(RoutineEditorDialog, {
    props: { open: true, profiles, membershipProfileIds, routine, saving },
    global: {
      plugins: [createI18n({ legacy: false, locale, messages: productionLocaleMessages })],
    },
    attachTo: document.body,
  });
  wrappers.push(wrapper);
  await flushPromises();
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  await flushPromises();
  return wrapper;
}

async function submit(wrapper: Awaited<ReturnType<typeof openEditor>>) {
  await element('#routine-editor-form').trigger('submit');
  const saved = wrapper.emitted('save')?.at(-1)?.[0] as { trigger: RoutineTriggerDto } | undefined;
  if (saved) expect(RoutineTriggerSchema.safeParse(saved.trigger).success).toBe(true);
  return saved?.trigger;
}

async function openChip(id: string) {
  await testId(id).trigger('click');
  await flushPromises();
}

async function editNumber(name: string, value: string) {
  const input = element(`[data-testid="routine-${name}"] input`);
  await input.setValue(value);
  await input.trigger('blur');
  await flushPromises();
}

describe('RoutineEditorDialog Product controls', () => {
  const preservedTriggers: RoutineTriggerDto[] = [
    {
      ...wallClock,
      recurrence: { ...wallClock.recurrence, count: 7, until: 1_900_000_000_000 },
    },
    {
      type: 'Elapsed',
      timingOwner: 'scheduler',
      durationMs: 90_123,
      anchor: 'last-satisfied',
    },
    {
      type: 'ActiveUsage',
      timingOwner: 'local-runtime',
      requiredActiveMs: 90_123,
      anchor: 'last-satisfied',
      naturalBreakCredit: { idleDurationMs: 150_321, effect: 'satisfy-and-reset' },
      protocolBreakCredit: { kind: 'Eye', minimumBreakMs: 20_123 },
    },
  ];

  it.each(preservedTriggers)(
    'preserves the complete $type trigger when only renaming',
    async (trigger) => {
      const wrapper = await openEditor(trigger);
      await testId('routine-name-input').setValue('Renamed routine');
      expect(await submit(wrapper)).toEqual(trigger);
      expect(wrapper.emitted('save')?.at(-1)?.[0]).toMatchObject({ name: 'Renamed routine' });
    },
  );

  it('preserves recurrence limits when changing the local time', async () => {
    const trigger = preservedTriggers[0]!;
    const wrapper = await openEditor(trigger);
    await openChip('routine-local-time-chip');
    await testId('routine-local-time-hour').setValue('13');
    await testId('routine-local-time-minute').setValue('23');
    expect(await submit(wrapper)).toEqual({ ...trigger, localTime: '13:23' });
  });

  it('changes only the elapsed anchor while preserving fractional minutes', async () => {
    const trigger = preservedTriggers[1]!;
    const wrapper = await openEditor(trigger);
    wrapper
      .findComponent({ name: 'ElapsedTriggerEditor' })
      .vm.$emit('update:anchor', 'profile-activation');
    await flushPromises();
    expect(await submit(wrapper)).toEqual({
      ...trigger,
      anchor: 'profile-activation',
      timingOwner: 'local-runtime',
    });
    await openChip('routine-duration-chip');
    await editNumber('durationMinutes', '3');
    expect(await submit(wrapper)).toEqual({
      ...trigger,
      anchor: 'profile-activation',
      timingOwner: 'local-runtime',
      durationMs: 180_000,
    });
  });

  it('preserves protocol credit and fractional idle duration when changing active duration', async () => {
    const trigger = preservedTriggers[2]!;
    const wrapper = await openEditor(trigger);
    await openChip('routine-active-duration-chip');
    await editNumber('activeMinutes', '4');
    expect(await submit(wrapper)).toEqual({ ...trigger, requiredActiveMs: 240_000 });
  });

  it('shows required feedback only after blur and keeps a failed save draft editable', async () => {
    const wrapper = await openEditor();
    const name = testId('routine-name-input');
    expect(name.attributes('aria-invalid')).toBeUndefined();
    await name.trigger('blur');
    expect(name.attributes('aria-invalid')).toBe('true');
    expect(testId('routine-name-limit-error').text()).toBe('Enter a routine name');
    await name.setValue('Keep my draft');
    expect(document.querySelector('[data-testid="routine-name-limit-error"]')).toBeNull();
    expect(name.classes()).toContain('focus-visible:ring-0');
    await wrapper.setProps({ submitError: 'Offline: try again' });
    expect(testId('routine-submit-error').attributes('title')).toBe('Offline: try again');
    expect((name.element as HTMLTextAreaElement).value).toBe('Keep my draft');
    await element('#routine-editor-form').trigger('submit');
    expect(wrapper.emitted('save')?.at(-1)?.[0]).toMatchObject({ name: 'Keep my draft' });
  });

  it('keeps name and description limit feedback within a reserved accessible line', async () => {
    await openEditor();

    const name = testId('routine-name-input');
    expect(name.attributes('aria-describedby')).toBeUndefined();
    expect(name.element.nextElementSibling?.classList.contains('min-h-4')).toBe(true);
    await name.setValue('n'.repeat(101));
    await flushPromises();

    expect((name.element as HTMLTextAreaElement).value).toHaveLength(100);
    expect(name.attributes('aria-describedby')).toBe('routine-name-limit-feedback');
    expect(testId('routine-name-limit-error').attributes('role')).toBe('alert');
    expect(testId('routine-name-limit-error').classes()).toContain('truncate');
    expect(name.classes()).toContain('focus-visible:ring-0');

    const description = testId('routine-description-input');
    expect(description.element.nextElementSibling?.classList.contains('min-h-4')).toBe(true);
    await description.setValue('d'.repeat(2001));
    await flushPromises();

    expect((description.element as HTMLTextAreaElement).value).toHaveLength(2000);
    expect(description.attributes('aria-describedby')).toBe('routine-description-limit-feedback');
    expect(testId('routine-description-limit-error').attributes('role')).toBe('alert');
    expect(description.classes()).toContain('focus-visible:ring-0');
  });

  it('defaults a new WallClock to Product zone and Product today', async () => {
    // A fixed instant is already the following day in the Product zone.
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-01T20:00:00Z'));
    const wrapper = await openEditor();
    await testId('routine-name-input').setValue('New routine');
    await openChip('routine-trigger-type');
    await testId('routine-trigger-option-WallClock').trigger('click');
    await flushPromises();
    const trigger = await submit(wrapper);
    expect(getProductTodayYmd()).toBe('2026-10-02');
    expect(trigger).toEqual({
      ...wallClock,
      localTime: '09:00',
      timeZone: 'Asia/Shanghai',
      recurrence: { ...wallClock.recurrence, startDate: '2026-10-02' },
    });
  });

  it('localizes time accessibility and timezone search/default/empty text in zh-CN', async () => {
    const wrapper = await openEditor(
      { ...wallClock, timeZone: requireTimeZoneId('Asia/Shanghai') },
      false,
      'zh-CN',
    );
    const chips = testId('routine-property-chips');
    expect(chips.find('[data-testid="routine-local-time-chip"]').text()).toBe('07:45');
    expect(chips.find('[data-testid="routine-frequency-chip"]').text()).toBe('每天');
    expect(document.querySelector('[data-testid="routine-local-time-hour"]')).toBeNull();
    expect(document.querySelector('[data-testid="routine-trigger-configuration"]')).toBeNull();

    await openChip('routine-local-time-chip');
    expect(testId('routine-local-time-hour').attributes('aria-label')).toBe('小时');
    expect(testId('routine-local-time-minute').attributes('aria-label')).toBe('分钟');
    expect(testId('routine-time-zone').attributes('aria-label')).toBe('时区');
    expect(testId('routine-time-zone').text()).toContain('默认时区');
    await openChip('routine-time-zone');
    expect(testId('routine-time-zone-search').attributes('placeholder')).toBe('搜索时区…');
    expect(element('[data-zone-id="Asia/Shanghai"]').text()).toContain('默认时区');
    await testId('routine-time-zone-search').setValue('Mars/Olympus_Mons');
    await flushPromises();
    expect(document.body.textContent).toContain('未找到时区');
    expect(await submit(wrapper)).toEqual({ ...wallClock, timeZone: 'Asia/Shanghai' });
  });

  it('saves an existing zone override, Hm and Ymd unchanged', async () => {
    const wrapper = await openEditor(wallClock);
    expect(testId('routine-local-time-chip').text()).toBe('07:45');
    expect(testId('routine-frequency-chip').text()).toBe('Daily');
    expect(testId('routine-time-zone').text()).toContain('America/New_York');
    expect(await submit(wrapper)).toEqual(wallClock);
  });

  it('emits exact selected time/date/zone and retains day-only date precision', async () => {
    const wrapper = await openEditor(wallClock);
    await openChip('routine-local-time-chip');
    await testId('routine-local-time-hour').setValue('1');
    expect(testId('routine-local-time-hour').element).toHaveProperty('value', '1');
    await testId('routine-local-time-hour').setValue('13');
    await flushPromises();
    expect(document.activeElement).toBe(testId('routine-local-time-minute').element);
    await testId('routine-local-time-minute').setValue('2');
    expect(testId('routine-local-time-minute').element).toHaveProperty('value', '2');
    await testId('routine-local-time-minute').setValue('23');
    expect(testId('routine-local-time-chip').text()).toBe('13:23');

    await openChip('routine-start-date');
    expect(document.querySelector('[data-testid="routine-start-date-precision-month"]')).toBeNull();
    await testId('routine-start-date-query').setValue('2026/11/03');
    await testId('routine-start-date-query').trigger('keydown', { key: 'Enter' });
    await element('[data-testid="routine-start-date-query"]').trigger('keydown', { key: 'Escape' });
    await flushPromises();
    await openChip('routine-time-zone');
    await testId('routine-time-zone-search').setValue('Asia/Tokyo');
    await flushPromises();
    await element('[data-zone-id="Asia/Tokyo"]').trigger('click');
    expect(await submit(wrapper)).toEqual({
      ...wallClock,
      localTime: '13:23',
      timeZone: 'Asia/Tokyo',
      recurrence: { ...wallClock.recurrence, startDate: '2026-11-03' },
    });
  });

  it('keeps invalid Hm drafts from changing the persisted value', async () => {
    const wrapper = await openEditor(wallClock);
    await openChip('routine-local-time-chip');
    await testId('routine-local-time-hour').setValue('24');
    await testId('routine-local-time-hour').trigger('blur');
    expect(testId('routine-local-time-hour').element).toHaveProperty('value', '07');
    expect(await submit(wrapper)).toEqual(wallClock);
  });

  it('keeps recurrence interval at its minimum and formats weekly/interval chip summaries', async () => {
    const wrapper = await openEditor(wallClock, false, 'zh-CN');
    await openChip('routine-frequency-chip');
    const input = element('[data-testid="routine-recurrenceInterval"] input');
    expect(input.attributes('aria-valuemin')).toBe('1');
    await input.trigger('keydown', { key: 'ArrowDown' });
    await editNumber('recurrenceInterval', '0');
    expect(testId('routine-frequency-chip').text()).toBe('每天');

    await editNumber('recurrenceInterval', '2');
    expect(testId('routine-frequency-chip').text()).toBe('每 2 天');

    await editNumber('recurrenceInterval', '1');
    await testId('routine-frequency-option-weekly').trigger('click');
    await testId('routine-weekday-1').trigger('click');
    await testId('routine-weekday-3').trigger('click');
    await testId('routine-weekday-5').trigger('click');
    await flushPromises();
    expect(testId('routine-frequency-chip').text()).toBe('每周一、三、五');
    expect(await submit(wrapper)).toEqual({
      ...wallClock,
      recurrence: {
        ...wallClock.recurrence,
        frequency: 'weekly',
        interval: 1,
        byWeekday: [1, 3, 5],
      },
    });
  });

  it('supports panel presentation and single-digit time commit when closing the time popover', async () => {
    vi.spyOn(Intl, 'supportedValuesOf').mockReturnValue(['Asia/Shanghai', 'America/New_York']);
    const profile = createDefaultUserPreferenceProfile();
    setProductTimePreferences({
      ...profile,
      regional: { ...profile.regional, timeZone: 'Asia/Shanghai' },
    });
    const wrapper = mount(RoutineEditorDialog, {
      props: {
        open: true,
        presentation: 'panel',
        profiles: [],
        routine: {
          id: 'routine-panel',
          name: 'Evening',
          description: null,
          enabled: true,
          trigger: {
            ...wallClock,
            recurrence: {
              ...wallClock.recurrence,
              frequency: 'weekly',
              interval: 2,
              byWeekday: [1, 3, 5],
            },
          },
          version: 1,
          createdAt: '2026-10-01T00:00:00.000Z',
          updatedAt: '2026-10-01T00:00:00.000Z',
        },
      },
      global: {
        plugins: [
          createI18n({ legacy: false, locale: 'en-US', messages: productionLocaleMessages }),
        ],
      },
      attachTo: document.body,
    });
    wrappers.push(wrapper);
    await flushPromises();
    expect(
      element('[data-testid="routine-editor-dialog"][data-editor-presentation="pane"]').exists(),
    ).toBe(true);
    expect(testId('routine-frequency-chip').text()).toBe('Every 2 week(s) · Mon, Wed, Fri');

    await openChip('routine-local-time-chip');
    await testId('routine-local-time-hour').setValue('9');
    await testId('routine-local-time-hour').trigger('keydown', { key: 'Escape' });
    await flushPromises();
    expect(testId('routine-local-time-chip').text()).toBe('09:45');
    expect(await submit(wrapper)).toMatchObject({
      localTime: '09:45',
      recurrence: { frequency: 'weekly', interval: 2, byWeekday: [1, 3, 5] },
    });
  });

  it.each(['last-satisfied', 'routine-activation', 'profile-activation'] as const)(
    'preserves Elapsed %s and its duration minimum',
    async (anchor) => {
      const trigger: RoutineTriggerDto =
        anchor === 'profile-activation'
          ? { type: 'Elapsed', timingOwner: 'local-runtime', durationMs: 60_000, anchor }
          : { type: 'Elapsed', timingOwner: 'scheduler', durationMs: 60_000, anchor };
      const wrapper = await openEditor(trigger);
      expect(await submit(wrapper)).toEqual(trigger);
      await openChip('routine-duration-chip');
      expect(
        element('[data-testid="routine-durationMinutes"] input').attributes('aria-valuemin'),
      ).toBe('1');
      await editNumber('durationMinutes', '0');
      expect(await submit(wrapper)).toEqual(trigger);
    },
  );

  it.each(['last-satisfied', 'profile-activation'] as const)(
    'preserves ActiveUsage %s and minima 1/0',
    async (anchor) => {
      const trigger: RoutineTriggerDto = {
        type: 'ActiveUsage',
        timingOwner: 'local-runtime',
        requiredActiveMs: 60_000,
        anchor,
        naturalBreakCredit: null,
        protocolBreakCredit: null,
      };
      const wrapper = await openEditor(trigger);
      expect(await submit(wrapper)).toEqual(trigger);
      await openChip('routine-active-duration-chip');
      expect(
        element('[data-testid="routine-activeMinutes"] input').attributes('aria-valuemin'),
      ).toBe('1');
      await editNumber('activeMinutes', '0');
      await element('[data-testid="routine-activeMinutes"] input').trigger('keydown', {
        key: 'Escape',
      });
      await flushPromises();
      await openChip('routine-natural-break-chip');
      expect(
        element('[data-testid="routine-naturalBreakMinutes"] input').attributes('aria-valuemin'),
      ).toBe('0');
      await editNumber('naturalBreakMinutes', '-1');
      expect(await submit(wrapper)).toEqual(trigger);
      await editNumber('naturalBreakMinutes', '5');
      expect(await submit(wrapper)).toEqual({
        ...trigger,
        naturalBreakCredit: { idleDurationMs: 300_000, effect: 'satisfy-and-reset' },
      });
    },
  );

  it('round-trips profile scope through the extracted control without moving membership ownership', async () => {
    const profiles: RoutineProfileDto[] = [
      {
        id: 'profile-1',
        name: 'Work',
        description: null,
        enabled: true,
        active: true,
        version: 1,
        createdAt: '2026-10-01T00:00:00.000Z',
        updatedAt: '2026-10-01T00:00:00.000Z',
      },
    ];
    const wrapper = await openEditor(undefined, false, 'en-US', profiles, ['profile-1']);
    await testId('routine-name-input').setValue('Scoped routine');
    expect(testId('routine-profile-picker').text()).toContain('Work');

    await element('#routine-editor-form').trigger('submit');
    const saved = wrapper.emitted('save')?.at(-1)?.[0] as
      | { profileIds: string[]; trigger: RoutineTriggerDto | null }
      | undefined;
    expect(saved?.profileIds).toEqual(['profile-1']);
    expect(saved?.trigger).toBeNull();
  });

  it('guards dirty cancellation from the canonical opening snapshot', async () => {
    const wrapper = await openEditor(wallClock);

    await testId('routine-editor-dialog-close').trigger('click');
    await flushPromises();
    expect(confirmMock).not.toHaveBeenCalled();
    expect(wrapper.emitted('update:open')).toEqual([[false]]);

    await wrapper.setProps({ open: true });
    await flushPromises();
    await testId('routine-name-input').setValue('Changed morning');
    await testId('routine-editor-dialog-close').trigger('click');
    await flushPromises();

    expect(confirmMock).toHaveBeenCalledOnce();
    expect(wrapper.emitted('update:open')?.at(-1)).toEqual([false]);
  });

  it('keeps a dirty Routine draft open when discard confirmation is rejected', async () => {
    confirmMock.mockResolvedValueOnce(false);
    const wrapper = await openEditor(wallClock);
    await testId('routine-description-input').setValue('Keep this draft');
    await testId('routine-editor-dialog-close').trigger('click');
    await flushPromises();

    expect(confirmMock).toHaveBeenCalledOnce();
    expect(wrapper.emitted('update:open')).toBeUndefined();
    expect(testId('routine-description-input').element).toHaveProperty('value', 'Keep this draft');
  });

  it('blocks edits and saving while busy', async () => {
    const wrapper = await openEditor(wallClock, true);
    expect(testId('routine-local-time-chip').attributes('disabled')).toBeDefined();
    expect(testId('routine-start-date').attributes('disabled')).toBeDefined();
    expect(testId('routine-frequency-chip').attributes('disabled')).toBeDefined();
    expect(testId('routine-time-zone').attributes('disabled')).toBeDefined();
    expect(await submit(wrapper)).toBeUndefined();
  });
});
