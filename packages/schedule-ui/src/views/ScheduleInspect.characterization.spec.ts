import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';
import { createI18n } from 'vue-i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultUserPreferenceProfile } from '@memoflow/setting-contracts';
import { setProductTimePreferences } from '@schedule-ui-test-host/shared/utils/product-time';
import { asInstant } from '@memoflow/time';
import type {
  CalendarEntryClientDTO,
  CalendarEventProjection,
  CreateScheduleRequest,
} from '@memoflow/schedule-contracts';
import { GOAL_SERVICE_KEY } from '@schedule-ui-test-host/di/keys';
import { productionLocaleMessages } from '@schedule-ui-test-host/locales/production-messages';
import ScheduleCalendarView from './ScheduleCalendarView.vue';
import PlannerDayDialog from '../components/PlannerDayDialog.vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { toast } from 'vue-sonner';
import PlannerEventDialog from '../components/PlannerEventDialog.vue';
import { SCHEDULE_UI_HOST_KEY, type ScheduleUiHost } from '../schedule-ui-host';
import { createScheduleUiTestHost, TaskOccurrenceQuickSurface } from '../test/test-host';

let scheduleHost!: ScheduleUiHost;

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  narrow: false,
  scheduleError: { value: null as string | null },
  taskError: { value: null as string | null },
  fetchForRange: vi.fn(),
  calendarEntries: { value: [] as CalendarEntryClientDTO[] },
  updateCalendarEntry: vi.fn(),
  createCalendarEntry: vi.fn(),
  deleteCalendarEntry: vi.fn(),
  rescheduleOccurrence: vi.fn(),
  completeOccurrence: vi.fn(),
  updateGoal: vi.fn(),
}));

vi.mock('vue-sonner', () => ({
  toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

vi.mock('@memoflow/ui-vue-shadcn', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@memoflow/ui-vue-shadcn')>()),
  useConfirm: mocks.confirm,
}));
vi.mock('../composables/useSchedule', () => ({
  useSchedule: () => ({
    calendarEntries: mocks.calendarEntries,
    error: mocks.scheduleError,
    updateCalendarEntry: mocks.updateCalendarEntry,
    createCalendarEntry: mocks.createCalendarEntry,
    deleteCalendarEntry: mocks.deleteCalendarEntry,
  }),
}));
vi.mock('../composables/useCalendarView', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../composables/useCalendarView')>()),
  useCalendarView: () => ({
    projections: ref([]),
    conflicts: ref([]),
    isLoading: ref(false),
    fetchForRange: mocks.fetchForRange,
    windowStart: ref(1),
    windowEnd: ref(2),
  }),
}));

enableAutoUnmount(afterEach);

const entry = {
  id: 'entry-1',
  identityId: 'owner',
  title: 'Deep work',
  description: 'Focus block',
  range: {
    kind: 'Timed',
    start: asInstant(Date.parse('2026-09-30T09:00:00Z')),
    end: asInstant(Date.parse('2026-09-30T10:00:00Z')),
  },
  location: 'Desk',
  attendees: [],
  version: 3,
  createdAt: Date.parse('2026-09-29T09:00:00Z'),
  updatedAt: Date.parse('2026-09-29T09:00:00Z'),
} as unknown as CalendarEntryClientDTO;

const projection: CalendarEventProjection = {
  identityId: 'owner',
  sourceType: 'schedule',
  sourceId: 'entry-1',
  title: 'Deep work',
  start: asInstant(Date.parse('2026-09-30T09:00:00Z')),
  end: asInstant(Date.parse('2026-09-30T10:00:00Z')),
  allDay: false,
  occupancy: 'blocking',
  displayMetadata: { semantic: 'calendar-entry', subtitle: 'Desk' },
  editableCapabilities: { move: true, resize: true },
  ownerCommandTarget: { ownerType: 'schedule.calendar-entry', ownerId: 'entry-1' },
  revision: 3,
};

const planner = defineComponent({
  name: 'PlannerCalendar',
  emits: ['event-click', 'select-range', 'day-click', 'mutation', 'range-change'],
  setup:
    (_, { emit }) =>
    () =>
      h(
        'button',
        { 'data-testid': 'entry-click', onClick: () => emit('event-click', projection) },
        'Deep work',
      ),
});

const shell = defineComponent({
  name: 'ProductDialogShell',
  props: ['open'],
  setup:
    (props, { slots }) =>
    () =>
      props.open
        ? h('section', [
            slots.title?.(),
            slots.description?.(),
            slots.default?.(),
            slots.footer?.(),
          ])
        : null,
});

const dialog = defineComponent({
  name: 'DialogStub',
  props: ['open'],
  emits: ['update:open'],
  setup:
    (props, { slots }) =>
    () =>
      props.open ? h('div', { 'data-testid': 'dialog-stub' }, slots.default?.()) : null,
});

const createDialog = defineComponent({
  name: 'CreateScheduleDialog',
  props: ['modelValue', 'schedule', 'initialRange', 'onSubmit'],
  emits: ['update:modelValue'],
  setup: (props) => () =>
    props.modelValue
      ? h(
          'div',
          { 'data-testid': 'create-schedule-dialog-stub' },
          props.schedule?.title ?? 'Create',
        )
      : null,
});

async function mountView() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<div />' } },
      { path: '/tasks/:id', name: 'task-detail', component: { template: '<div />' } },
    ],
  });
  await router.push('/');
  await router.isReady();

  return mount(ScheduleCalendarView, {
    global: {
      plugins: [
        createI18n({ legacy: false, locale: 'en-US', messages: productionLocaleMessages }),
        router,
      ],
      provide: {
        [SCHEDULE_UI_HOST_KEY as symbol]: scheduleHost,
        [GOAL_SERVICE_KEY as symbol]: { updateGoal: mocks.updateGoal },
      },
      stubs: {
        PlannerCalendar: planner,
        PlannerDayDialog: true,
        TaskOccurrenceQuickSurface: true,
        CreateScheduleDialog: createDialog,
        Dialog: dialog,
        Sheet: dialog,
        SheetTitle: { template: '<h2><slot /></h2>' },
        SheetDescription: { template: '<p><slot /></p>' },
        SheetContent: defineComponent({
          setup:
            (_, { slots }) =>
            () =>
              h('section', slots.default?.()),
        }),
        ProductDialogShell: shell,
      },
    },
  });
}

describe('Schedule CalendarEntry inspect — SCHED-4201', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.narrow = false;
    mocks.scheduleError.value = null;
    mocks.taskError.value = null;
    mocks.fetchForRange.mockResolvedValue(undefined);
    mocks.calendarEntries.value = [entry];
    mocks.confirm.mockResolvedValue(true);
    mocks.deleteCalendarEntry.mockResolvedValue(true);
    mocks.updateCalendarEntry.mockResolvedValue({ ok: true, data: { ...entry, version: 4 } });
    mocks.createCalendarEntry.mockResolvedValue(entry);
    scheduleHost = createScheduleUiTestHost({
      useTask: () =>
        ({
          error: mocks.taskError,
          rescheduleOccurrence: mocks.rescheduleOccurrence,
          completeOccurrence: mocks.completeOccurrence,
        }) as never,
      usePanelWidth: () => ({ isNarrow: ref(mocks.narrow) }),
      usePanelSurfaceStatus: () => undefined,
    });
    const profile = createDefaultUserPreferenceProfile();
    setProductTimePreferences({ ...profile, regional: { ...profile.regional, timeZone: 'UTC' } });
  });

  afterEach(() => setProductTimePreferences(createDefaultUserPreferenceProfile()));

  it.each(['calendar', 'day-dialog'])(
    'opens the shared dialog from %s without owner mutation',
    async (source) => {
      const wrapper = await mountView();
      expect(wrapper.getComponent(PlannerEventDialog).props('open')).toBe(false);

      if (source === 'calendar') await wrapper.get('[data-testid="entry-click"]').trigger('click');
      else wrapper.getComponent({ name: 'PlannerDayDialog' }).vm.$emit('event-click', projection);
      await flushPromises();

      const detail = wrapper.getComponent(PlannerEventDialog);
      expect(detail.props('open')).toBe(true);
      expect(detail.props('event')).toEqual(projection);
      expect(detail.text()).toContain('Deep work');
      expect(detail.text()).toContain('09:00');
      expect(detail.text()).toContain('10:00');
      expect(detail.find('[data-testid="planner-event-edit"]').exists()).toBe(true);
      expect(detail.find('[data-testid="planner-event-delete"]').exists()).toBe(true);
      expect(mocks.updateCalendarEntry).not.toHaveBeenCalled();
      expect(mocks.deleteCalendarEntry).not.toHaveBeenCalled();
      expect(wrapper.findComponent(TaskOccurrenceQuickSurface).exists()).toBe(false);
    },
  );

  it('repeated inspect and rerender paths reuse loaded owner facts without another range fetch', async () => {
    const wrapper = await mountView();
    wrapper.getComponent(planner).vm.$emit('range-change', {
      view: 'month',
      start: projection.start,
      end: projection.end,
    });
    await flushPromises();
    expect(mocks.fetchForRange).toHaveBeenCalledTimes(1);
    const initialReads = mocks.fetchForRange.mock.calls.length;
    for (let i = 0; i < 3; i++) {
      await wrapper.get('[data-testid="entry-click"]').trigger('click');
      await flushPromises();
      expect(wrapper.getComponent(PlannerEventDialog).props('event')).toEqual(projection);
      wrapper.vm.$forceUpdate();
      wrapper.getComponent(PlannerEventDialog).vm.$emit('update:open', false);
      await flushPromises();
    }
    expect(mocks.fetchForRange).toHaveBeenCalledTimes(initialReads);
    expect(mocks.updateCalendarEntry).not.toHaveBeenCalled();
    expect(mocks.deleteCalendarEntry).not.toHaveBeenCalled();
  });

  it('reuses CreateScheduleDialog edit mode and sends the current version to the owner command', async () => {
    const wrapper = await mountView();
    await wrapper.get('[data-testid="entry-click"]').trigger('click');
    await flushPromises();

    wrapper.getComponent(PlannerEventDialog).vm.$emit('edit', projection);
    await flushPromises();

    const editor = wrapper.getComponent({ name: 'CreateScheduleDialog' });
    expect(editor.props('modelValue')).toBe(true);
    expect(editor.props('schedule')).toEqual(entry);

    const request: CreateScheduleRequest = {
      name: 'Deep work updated',
      description: 'Focus block',
      range: entry.range,
      location: 'Library',
      attendees: [],
      autoDetectConflicts: true,
    };
    await expect(editor.props('onSubmit')(request)).resolves.toBe(true);

    expect(mocks.updateCalendarEntry).toHaveBeenCalledWith('entry-1', {
      name: 'Deep work updated',
      description: 'Focus block',
      range: entry.range,
      location: 'Library',
      attendees: [],
      expectedVersion: 3,
    });
    await editor.props('onSubmit')({
      ...request,
      description: undefined,
      location: undefined,
      attendees: undefined,
    });
    expect(mocks.updateCalendarEntry).toHaveBeenLastCalledWith(
      'entry-1',
      expect.objectContaining({ description: '', location: '', attendees: [], expectedVersion: 3 }),
    );
    expect(mocks.createCalendarEntry).not.toHaveBeenCalled();
  });

  it('confirms and deletes a CalendarEntry through the Schedule owner command', async () => {
    const wrapper = await mountView();
    await wrapper.get('[data-testid="entry-click"]').trigger('click');
    await flushPromises();

    wrapper.getComponent(PlannerEventDialog).vm.$emit('delete', projection);
    await flushPromises();

    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive' }));
    expect(mocks.deleteCalendarEntry).toHaveBeenCalledWith('entry-1', 3);
    expect(wrapper.getComponent(PlannerEventDialog).props('open')).toBe(false);
  });
  it.each(['missing', 'stale'])(
    'rejects %s inspect actions with deterministic feedback',
    async (kind) => {
      mocks.calendarEntries.value = kind === 'missing' ? [] : [{ ...entry, version: 4 }];
      mocks.fetchForRange.mockRejectedValue(new Error('owner refresh failed'));
      const wrapper = await mountView();
      const detail = wrapper.getComponent(PlannerEventDialog);
      detail.vm.$emit('edit', projection);
      detail.vm.$emit('delete', projection);
      await flushPromises();
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('no longer available'));
      expect(toast.warning).toHaveBeenCalledWith(
        expect.stringContaining('latest schedule could not'),
      );
      expect(mocks.confirm).not.toHaveBeenCalled();
      expect(mocks.updateCalendarEntry).not.toHaveBeenCalled();
      expect(mocks.deleteCalendarEntry).not.toHaveBeenCalled();
    },
  );

  it('preserves inspect after cancellation and failed delete', async () => {
    const wrapper = await mountView();
    await wrapper.get('[data-testid="entry-click"]').trigger('click');
    const detail = wrapper.getComponent(PlannerEventDialog);
    mocks.confirm.mockResolvedValueOnce(false);
    detail.vm.$emit('delete', projection);
    await flushPromises();
    expect(mocks.deleteCalendarEntry).not.toHaveBeenCalled();
    mocks.deleteCalendarEntry.mockResolvedValueOnce(false);
    detail.vm.$emit('delete', projection);
    await flushPromises();
    expect(detail.props('open')).toBe(true);
    expect(toast.error).toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('rechecks the version after destructive confirmation', async () => {
    mocks.confirm.mockImplementation(async () => {
      mocks.calendarEntries.value = [{ ...entry, version: 4 }];
      return true;
    });
    const wrapper = await mountView();
    wrapper.getComponent(PlannerEventDialog).vm.$emit('delete', projection);
    await flushPromises();
    expect(mocks.deleteCalendarEntry).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalled();
  });

  it.each(['create', 'update', 'delete'])(
    'reports committed %s plus refresh warning without false failure',
    async (command) => {
      mocks.fetchForRange.mockRejectedValue(new Error('refresh failed'));
      const wrapper = await mountView();
      const detail = wrapper.getComponent(PlannerEventDialog);
      if (command === 'delete') {
        detail.vm.$emit('delete', projection);
        await flushPromises();
        expect(detail.props('open')).toBe(false);
      } else {
        if (command === 'update') detail.vm.$emit('edit', projection);
        await flushPromises();
        const saved = await wrapper
          .getComponent({ name: 'CreateScheduleDialog' })
          .props('onSubmit')({ name: entry.title, range: entry.range });
        expect(saved).toBe(true);
      }
      expect(toast.success).toHaveBeenCalledOnce();
      expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('could not refresh'));
      expect(toast.error).not.toHaveBeenCalled();
    },
  );

  it('warns when the Schedule owner read reports a refresh failure without rejecting', async () => {
    mocks.fetchForRange.mockImplementation(async () => {
      mocks.scheduleError.value = 'Owner read failed';
    });
    const wrapper = await mountView();
    const saved = await wrapper.getComponent({ name: 'CreateScheduleDialog' }).props('onSubmit')({
      name: entry.title,
      range: entry.range,
    });
    expect(saved).toBe(true);
    expect(toast.success).toHaveBeenCalledOnce();
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('could not refresh'));
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('keeps an edit draft on owner rejection or owner facts changing during editing', async () => {
    const wrapper = await mountView();
    wrapper.getComponent(PlannerEventDialog).vm.$emit('edit', projection);
    await flushPromises();
    const editor = wrapper.getComponent({ name: 'CreateScheduleDialog' });
    const request = { name: entry.title, range: entry.range };
    mocks.updateCalendarEntry.mockResolvedValueOnce({
      ok: false,
      error: { code: 'VERSION_CONFLICT' },
    });
    expect(await editor.props('onSubmit')(request)).toBe(false);
    expect(editor.props('modelValue')).toBe(true);
    mocks.calendarEntries.value = [{ ...entry, version: 4 }];
    expect(await editor.props('onSubmit')(request)).toBe(false);
    expect(mocks.updateCalendarEntry).toHaveBeenCalledOnce();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it.each([
    ['calendar', false],
    ['day-dialog', false],
    ['calendar', true],
    ['day-dialog', true],
  ] as const)('opens Task inspect from %s with narrow=%s', async (source, narrow) => {
    mocks.narrow = narrow;
    const wrapper = await mountView();
    const event: CalendarEventProjection = {
      ...projection,
      sourceType: 'task',
      sourceId: 'occurrence-1',
      displayMetadata: { semantic: 'task-occurrence', status: 'Pending' },
      ownerCommandTarget: { ownerType: 'task.occurrence', ownerId: 'occurrence-1' },
    };
    wrapper
      .getComponent({ name: source === 'calendar' ? 'PlannerCalendar' : 'PlannerDayDialog' })
      .vm.$emit('event-click', event);
    await flushPromises();
    expect(wrapper.getComponent(PlannerEventDialog).props('open')).toBe(true);
    expect(wrapper.getComponent(TaskOccurrenceQuickSurface).props('occurrenceId')).toBe(
      'occurrence-1',
    );
    expect(wrapper.getComponent({ name: 'PlannerDayDialog' }).props('open')).toBe(false);
    expect(mocks.completeOccurrence).not.toHaveBeenCalled();
  });

  it.each(['goal', 'routine', 'task'] as const)(
    'preserves %s inspect routing without Schedule CRUD',
    async (sourceType) => {
      const wrapper = await mountView();
      const event = { ...projection, sourceType };
      wrapper.getComponent({ name: 'PlannerDayDialog' }).vm.$emit('event-click', event);
      await flushPromises();
      const detail = wrapper.getComponent(PlannerEventDialog);
      expect(detail.props('open')).toBe(true);
      expect(detail.find('[data-testid="planner-event-edit"]').exists()).toBe(false);
      expect(detail.find('[data-testid="planner-event-delete"]').exists()).toBe(false);
      if (sourceType === 'task') {
        expect(wrapper.getComponent(TaskOccurrenceQuickSurface).props('occurrenceId')).toBe(
          'entry-1',
        );
        wrapper.getComponent(TaskOccurrenceQuickSurface).vm.$emit('open-plan', 'plan-1');
        await flushPromises();
        expect(wrapper.vm.$router.currentRoute.value.path).toBe('/tasks/plan-1');
        expect(detail.props('open')).toBe(false);
      }
      expect(mocks.completeOccurrence).not.toHaveBeenCalled();
      expect(mocks.updateCalendarEntry).not.toHaveBeenCalled();
    },
  );

  it('renders a goal lifecycle status with translated copy instead of the raw enum', async () => {
    const wrapper = mount(PlannerEventDialog, {
      props: {
        open: true,
        event: {
          ...projection,
          sourceType: 'goal',
          sourceId: 'goal-1:target',
          displayMetadata: { semantic: 'goal-target', status: 'InProgress' },
          ownerCommandTarget: { ownerType: 'goal.goal', ownerId: 'goal-1' },
        },
      },
      global: {
        plugins: [
          createI18n({ legacy: false, locale: 'zh-CN', messages: productionLocaleMessages }),
        ],
        provide: { [SCHEDULE_UI_HOST_KEY as symbol]: scheduleHost },
        stubs: { Dialog: dialog, ProductDialogShell: shell },
      },
    });
    await flushPromises();

    const properties = wrapper.get('[data-testid="event-detail-properties"]');
    expect(properties.text()).toContain('进行中');
    expect(properties.text()).not.toContain('InProgress');
  });

  it.each(['day', 'event'])(
    'localizes the narrow %s sheet close accessible name',
    async (surface) => {
      mocks.narrow = true;
      const global = {
        plugins: [
          createI18n({ legacy: false, locale: 'zh-CN', messages: productionLocaleMessages }),
        ],
        provide: { [SCHEDULE_UI_HOST_KEY as symbol]: scheduleHost },
      };
      const wrapper =
        surface === 'day'
          ? mount(PlannerDayDialog, {
              attachTo: document.body,
              props: { open: true, date: new Date(projection.start), events: [projection] },
              global,
            })
          : mount(PlannerEventDialog, {
              attachTo: document.body,
              props: { open: true, event: projection },
              global,
            });
      await flushPromises();

      expect(document.querySelector('button[aria-label="关闭"]')).not.toBeNull();
      expect(document.querySelector('button[aria-label="Close"]')).toBeNull();
      wrapper.unmount();
    },
  );

  it.each([false, true])('shares day/event bodies and actions in narrow=%s', async (narrow) => {
    mocks.narrow = narrow;
    const wrapper = await mountView();
    await wrapper.get('[data-testid="entry-click"]').trigger('click');
    expect(wrapper.get('[data-testid="event-detail-properties"]').text()).toContain('09:00');
    await wrapper.get('[data-testid="planner-event-edit"]').trigger('click');
    expect(wrapper.getComponent({ name: 'CreateScheduleDialog' }).props('schedule')).toEqual(entry);
    const day = mount(PlannerDayDialog, {
      props: { open: true, date: new Date(projection.start), events: [projection] },
      global: {
        plugins: [
          createI18n({ legacy: false, locale: 'en-US', messages: productionLocaleMessages }),
        ],
        provide: { [SCHEDULE_UI_HOST_KEY as symbol]: scheduleHost },
        stubs: {
          Dialog: dialog,
          Sheet: dialog,
          SheetTitle: { template: '<h2><slot /></h2>' },
          SheetDescription: { template: '<p><slot /></p>' },
          ProductDialogShell: shell,
          SheetContent: defineComponent({
            setup:
              (_, { slots }) =>
              () =>
                h('section', slots.default?.()),
          }),
        },
      },
    });
    await day.get('[data-testid="planner-day-event-list"] button').trigger('click');
    expect(day.emitted('event-click')?.[0]).toEqual([projection]);
    expect(day.text()).toContain('09:00');
  });
  it('keeps one create session and its original selection across repeated select/create callbacks', async () => {
    const wrapper = await mountView();
    const calendar = wrapper.getComponent({ name: 'PlannerCalendar' });
    const range = { start: Number(projection.start), end: Number(projection.end), allDay: false };
    calendar.vm.$emit('day-click', new Date(range.start));
    calendar.vm.$emit('select-range', range);
    await flushPromises();
    const editor = wrapper.getComponent({ name: 'CreateScheduleDialog' });
    calendar.vm.$emit('select-range', { ...range, start: range.start + 60_000 });
    await wrapper.get('[data-testid="create-schedule-button"]').trigger('click');
    await flushPromises();
    calendar.vm.$emit('day-click', new Date(range.start));
    await flushPromises();
    expect(wrapper.getComponent({ name: 'PlannerDayDialog' }).props('open')).toBe(false);
    expect(editor.props('initialRange')).toEqual(range);
    expect(wrapper.findAll('[data-testid="create-schedule-dialog-stub"]')).toHaveLength(1);
    expect(mocks.createCalendarEntry).not.toHaveBeenCalled();
    editor.vm.$emit('update:modelValue', false);
    await flushPromises();
    calendar.vm.$emit('select-range', { ...range, start: range.start + 60_000 });
    await flushPromises();
    expect(editor.props('initialRange').start).toBe(range.start + 60_000);
  });

  it.each(['target-date-occupied', 'stale-version', 'generic'] as const)(
    'reports %s after rollback and refreshes only stale outcomes',
    async (reason) => {
      const wrapper = await mountView();
      wrapper.getComponent({ name: 'PlannerCalendar' }).vm.$emit('mutation', {
        status: 'conflict',
        code: 'CONFLICT',
        message: 'conflict',
        reason,
        ownerType: 'task.occurrence',
      });
      await flushPromises();
      expect(toast.warning).toHaveBeenCalledOnce();
      expect(mocks.fetchForRange).toHaveBeenCalledTimes(reason === 'stale-version' ? 1 : 0);
      if (reason === 'stale-version')
        expect(mocks.fetchForRange).toHaveBeenCalledWith(1, 2, { force: true });
      expect(mocks.rescheduleOccurrence).not.toHaveBeenCalled();
      expect(mocks.updateCalendarEntry).not.toHaveBeenCalled();
    },
  );

  it.each(['failed', 'invalid', 'unsupported', 'read-only', 'applied'] as const)(
    'reports %s without a second mutation or refresh',
    async (status) => {
      const wrapper = await mountView();
      wrapper.getComponent({ name: 'PlannerCalendar' }).vm.$emit('mutation', {
        status,
        message: 'outcome',
        code: 'INTERNAL_ERROR',
        ownerType: 'schedule.calendar-entry',
      });
      await flushPromises();
      expect(toast.error).toHaveBeenCalledTimes(
        ['failed', 'invalid', 'unsupported'].includes(status) ? 1 : 0,
      );
      expect(toast.info).toHaveBeenCalledTimes(status === 'read-only' ? 1 : 0);
      expect(mocks.fetchForRange).not.toHaveBeenCalled();
      expect(mocks.updateCalendarEntry).not.toHaveBeenCalled();
    },
  );
  it.each(['scheduleError', 'taskError'] as const)(
    'warns about a stored %s refresh failure without issuing another mutation',
    async (ownerError) => {
      mocks.fetchForRange.mockImplementation(async () => {
        mocks[ownerError].value = 'Owner read failed';
      });
      const wrapper = await mountView();
      wrapper.getComponent({ name: 'PlannerCalendar' }).vm.$emit('mutation', {
        status: 'conflict',
        code: 'CONFLICT',
        reason: 'stale-version',
        ownerType: 'schedule.calendar-entry',
      });
      await flushPromises();
      expect(toast.warning).toHaveBeenCalledTimes(2);
      expect(toast.warning).toHaveBeenLastCalledWith(
        expect.stringContaining('could not be refreshed'),
      );
      expect(mocks.fetchForRange).toHaveBeenCalledOnce();
      expect(mocks.updateCalendarEntry).not.toHaveBeenCalled();
      expect(mocks.rescheduleOccurrence).not.toHaveBeenCalled();
      expect(mocks.calendarEntries.value).toEqual([entry]);
    },
  );
});
