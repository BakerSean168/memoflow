import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { provide, ref } from 'vue';
import { ResultErrors, ok } from '@memoflow/transport-contracts/result';
import type { CalendarEntryClientDTO } from '@memoflow/schedule-contracts';
import type { GoalClientDTO } from '@memoflow/goal-contracts';
import type { RoutineUpcomingOccurrence } from '@memoflow/routine-contracts';
import type { TaskOccurrenceClientDTO, TaskPlanClientDTO } from '@memoflow/task-contracts';
import { useScheduleStore } from '@memoflow/schedule-ui';
import { useScheduleUiHost, type ScheduleUiHost } from '@memoflow/schedule-ui/host';
import { useTaskStore } from '@memoflow/task-ui';
import {
  GOAL_SERVICE_KEY,
  ROUTINE_SERVICE_KEY,
  SCHEDULE_SERVICE_KEY,
  TASK_SERVICE_KEY,
} from '../../../di/keys';
import { SERVER_STATE_IDENTITY_SCOPE_KEY } from '../../../platform/server-state';
import ScheduleCapsulePreview from './ScheduleCapsulePreview.vue';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type Scenario =
  | 'regular'
  | 'same-start'
  | 'all-day-only'
  | 'upcoming-only'
  | 'cross-midnight'
  | 'empty'
  | 'elapsed'
  | 'loading'
  | 'refreshing'
  | 'error'
  | 'cached-error'
  | 'partial'
  | 'source-limit'
  | 'no-identity'
  | 'denied'
  | 'many-rows'
  | 'identity-change';

function timed(id: string, title: string, start: number, end: number): CalendarEntryClientDTO {
  return {
    id,
    identityId: 'storybook',
    title,
    range: { kind: 'Timed', start, end },
    version: 1,
    createdAt: start,
    updatedAt: start,
  } as unknown as CalendarEntryClientDTO;
}

function allDay(
  id: string,
  title: string,
  start: string,
  end: string | null = null,
): CalendarEntryClientDTO {
  return {
    id,
    identityId: 'storybook',
    title,
    range: { kind: 'AllDay', start, end },
    version: 1,
    createdAt: 0,
    updatedAt: 0,
  } as unknown as CalendarEntryClientDTO;
}

function plan(id: string, name: string): TaskPlanClientDTO {
  return {
    id,
    identityId: 'storybook',
    name,
    description: null,
    status: 'Active',
    version: 1,
    deletedAt: null,
  } as unknown as TaskPlanClientDTO;
}

function atOccurrence(
  id: string,
  planId: string,
  targetMs: number,
  scheduleHost: ScheduleUiHost,
  status = 'Pending',
): TaskOccurrenceClientDTO {
  const time = scheduleHost.getProductTime();
  return {
    id,
    planId,
    identityId: 'storybook',
    occurrenceKey: `${id}:oc`,
    scheduleSnapshot: {
      date: String(time.calendar.toYmd(targetMs)),
      timing: { kind: 'At', time: time.format.hm(targetMs) },
    },
    importanceSnapshot: 'Normal',
    status,
    actualStartAt: null,
    result: null,
    checklistState: [],
    dueAt: targetMs,
    isOverdue: false,
    version: 1,
    createdAt: targetMs,
    updatedAt: targetMs,
    deletedAt: null,
  } as unknown as TaskOccurrenceClientDTO;
}

function goalFact(
  id: string,
  name: string,
  date: string,
  boundary: 'start' | 'target',
): GoalClientDTO {
  return {
    id,
    identityId: 'storybook',
    name,
    summary: null,
    description: null,
    status: 'InProgress',
    start: boundary === 'start' ? { kind: 'day', date } : null,
    target: boundary === 'target' ? { kind: 'day', date } : null,
    completedAt: null,
    archivedAt: null,
    sortOrder: 0,
    reminderConfig: null,
    labels: [],
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
    version: 1,
    keyResults: null,
    reviews: null,
    totalKeyResults: 0,
    completedKeyResults: 0,
    overallProgress: 0,
  } as unknown as GoalClientDTO;
}

function routineFact(id: string, title: string, occurrenceAt: number): RoutineUpcomingOccurrence {
  return {
    identityId: 'storybook',
    routineId: id,
    occurrenceKey: `${id}:wall-clock`,
    title,
    description: null,
    editable: false,
    occurrenceAt,
    endAt: null,
    revision: 1,
  } as unknown as RoutineUpcomingOccurrence;
}

interface ScenarioData {
  entries: CalendarEntryClientDTO[];
  occurrences: TaskOccurrenceClientDTO[];
  plans: TaskPlanClientDTO[];
  goals: GoalClientDTO[];
  routines: RoutineUpcomingOccurrence[];
  failures: { schedule?: boolean; task?: boolean; goal?: boolean; routine?: boolean };
  denied?: boolean;
  pending?: boolean;
  /** Seed the Schedule identity cache to simulate a refresh over a previous snapshot. */
  seed?: CalendarEntryClientDTO[];
}

function scenarioData(scenario: Scenario, now: number, scheduleHost: ScheduleUiHost): ScenarioData {
  const time = scheduleHost.getProductTime();
  const today = String(time.calendar.toYmd(now));
  const dayStart = scheduleHost.startOfDayMs(now);
  const dayEnd = scheduleHost.endOfDayMs(now);
  const data: ScenarioData = {
    entries: [],
    occurrences: [],
    plans: [],
    goals: [],
    routines: [],
    failures: {},
  };

  switch (scenario) {
    case 'regular':
      data.goals.push(goalFact('goal-review', '季度复盘', today, 'target'));
      data.entries.push(allDay('schedule-offsite', '团队共创日', today));
      data.entries.push(timed('schedule-design', '设计评审', now - 20 * MINUTE, now + 40 * MINUTE));
      data.entries.push(timed('schedule-joint', '联合讨论', now + HOUR, now + 100 * MINUTE));
      data.entries.push(
        timed('schedule-client', '客户沟通', now + 70 * MINUTE, now + 110 * MINUTE),
      );
      data.plans.push(plan('plan-review', '提交评审材料'));
      data.occurrences.push(
        atOccurrence('task-review', 'plan-review', now + 2 * HOUR, scheduleHost),
      );
      data.routines.push(routineFact('routine-stand', '站立活动', now + 3 * HOUR));
      break;
    case 'same-start':
      data.entries.push(timed('schedule-a', '联合讨论', now + HOUR, now + 2 * HOUR));
      data.entries.push(timed('schedule-b', '客户沟通', now + HOUR, now + 2 * HOUR));
      break;
    case 'all-day-only':
      data.goals.push(goalFact('goal-milestone', '阶段里程碑', today, 'target'));
      data.entries.push(allDay('schedule-offsite', '团队共创日', today));
      break;
    case 'upcoming-only':
      data.entries.push(timed('schedule-next', '方案评审', now + 45 * MINUTE, now + 75 * MINUTE));
      break;
    case 'cross-midnight':
      data.entries.push(timed('schedule-overnight', '跨夜部署', dayStart - HOUR, now + HOUR));
      data.entries.push(timed('schedule-late', '深夜评审', dayEnd - HOUR, dayEnd + 3 * HOUR));
      data.plans.push(plan('plan-deploy', '提交部署记录'));
      data.occurrences.push(
        atOccurrence('task-deploy', 'plan-deploy', now + 3 * HOUR, scheduleHost),
      );
      data.routines.push(routineFact('routine-wind', '收尾检查', now + 4 * HOUR));
      break;
    case 'empty':
      break;
    case 'elapsed':
      data.entries.push(timed('schedule-done', '已完成评审', now - 3 * HOUR, now - 2 * HOUR));
      break;
    case 'loading':
      data.pending = true;
      break;
    case 'refreshing':
      data.seed = [timed('schedule-cached', '缓存中的评审', now + HOUR, now + 2 * HOUR)];
      data.pending = true;
      break;
    case 'error':
      data.failures = { schedule: true, task: true, goal: true, routine: true };
      break;
    case 'cached-error':
      data.seed = [];
      data.failures = { schedule: true, task: true, goal: true, routine: true };
      break;
    case 'partial':
      data.entries.push(timed('schedule-available', '可用日程', now + HOUR, now + 2 * HOUR));
      data.failures = { goal: true, routine: true };
      break;
    case 'source-limit':
      data.plans = Array.from({ length: 200 }, (_, index) =>
        plan(`plan-${index}`, `任务计划 ${index + 1}`),
      );
      break;
    case 'many-rows':
      data.entries = Array.from({ length: 10 }, (_, index) =>
        timed(
          `schedule-row-${index}`,
          `第 ${index + 1} 项：跨团队季度规划与依赖梳理的长时间评审会议`,
          now + (index + 1) * 25 * MINUTE,
          now + (index + 1) * 25 * MINUTE + 20 * MINUTE,
        ),
      );
      break;
    case 'identity-change':
      data.entries.push(timed('schedule-identity', '身份 A 的评审', now + HOUR, now + 2 * HOUR));
      break;
    case 'no-identity':
      break;
    case 'denied':
      data.denied = true;
      break;
  }

  return data;
}

function capsuleTemplate(identitySwitch: boolean): string {
  return identitySwitch
    ? `<div style="width: min(480px, calc(100vw - 16px)); padding: 16px">
        <div style="display: flex; gap: 8px; margin-bottom: 12px">
          <button type="button" style="border: 1px solid rgba(0,0,0,.15); border-radius: 8px; padding: 4px 10px" @click="identity = 'identity-a'">身份 A</button>
          <button type="button" style="border: 1px solid rgba(0,0,0,.15); border-radius: 8px; padding: 4px 10px" @click="identity = 'identity-b'">身份 B</button>
          <span style="font-size: 12px; opacity: .65">当前：{{ identity }}</span>
        </div>
        <ScheduleCapsulePreview />
      </div>`
    : `<div style="width: min(480px, calc(100vw - 16px)); padding: 16px">
        <ScheduleCapsulePreview />
      </div>`;
}

const meta = {
  title: 'Business/AppVue/ScheduleCapsulePreview',
  component: ScheduleCapsulePreview,
  parameters: { layout: 'fullscreen' },
  render: (_args, { parameters }) => {
    const scenario = (parameters.scenario ?? 'regular') as Scenario;
    return {
      components: { ScheduleCapsulePreview },
      setup() {
        const scheduleHost = useScheduleUiHost();
        const now = Date.now();
        const data = scenarioData(scenario, now, scheduleHost);
        const runtime = scheduleHost.useServerStateRuntime();
        const identity = ref('identity-a');
        const identitySwitch = scenario === 'identity-change';

        runtime.queryClient.clear();
        useScheduleStore().reset();
        useTaskStore().reset();

        if (identitySwitch) {
          data.entries = [];
          provide(SERVER_STATE_IDENTITY_SCOPE_KEY, () => identity.value);
        }

        // The preview reads the renderer-provided scope; seed the cache under that key.
        const scope = scheduleHost.useServerStateIdentityScope()();
        if (data.seed !== undefined) {
          // Stale timestamp forces the refresh to hit the injected port instead of the seed.
          runtime.queryClient.setQueryData(
            scheduleHost.scheduleCalendarQueryKeys.entries(scope),
            data.seed,
            { updatedAt: 1 },
          );
        }

        const notReady = ResultErrors.internal('本次读取失败');
        const denied = ResultErrors.forbidden();
        const never = () => new Promise<never>(() => {});

        function entriesForIdentity(): CalendarEntryClientDTO[] {
          if (!identitySwitch) return data.entries;
          return [
            timed(
              `schedule-${identity.value}`,
              identity.value === 'identity-a' ? '身份 A 的评审' : '身份 B 的交接',
              now + HOUR,
              now + 2 * HOUR,
            ),
          ];
        }

        provide(SCHEDULE_SERVICE_KEY, {
          getSchedulesByAccount: async () => {
            if (data.pending) return never();
            if (data.denied) return denied;
            if (data.failures.schedule) return notReady;
            return ok(entriesForIdentity());
          },
        } as never);

        provide(GOAL_SERVICE_KEY, {
          listGoals: async () => {
            if (data.pending) return never();
            if (data.denied) return denied;
            if (data.failures.goal) return notReady;
            return ok({
              goals: data.goals,
              pagination: {
                page: 1,
                pageSize: 100,
                total: data.goals.length,
                hasMore: false,
              },
            });
          },
        } as never);

        provide(ROUTINE_SERVICE_KEY, {
          getUpcomingOccurrences: async () => {
            if (data.pending) return never();
            if (data.denied) return denied;
            if (data.failures.routine) return notReady;
            return ok({ occurrences: data.routines });
          },
        } as never);

        provide(TASK_SERVICE_KEY, {
          listOccurrencesByDateRange: async () => {
            if (data.pending) return never();
            if (data.denied) return denied;
            if (data.failures.task) return notReady;
            return ok(data.occurrences);
          },
          listPlans: async () => {
            if (data.pending) return never();
            if (data.denied) return denied;
            if (data.failures.task) return notReady;
            return ok({ plans: data.plans, total: data.plans.length });
          },
        } as never);

        if (scenario === 'no-identity') {
          provide(SERVER_STATE_IDENTITY_SCOPE_KEY, () => '');
        }

        return { identity, identitySwitch };
      },
      template: capsuleTemplate(scenario === 'identity-change'),
    };
  },
} satisfies Meta<typeof ScheduleCapsulePreview>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Regular: Story = { parameters: { scenario: 'regular' } };
export const SameStartAndOverlap: Story = { parameters: { scenario: 'same-start' } };
export const AllDayOnly: Story = { parameters: { scenario: 'all-day-only' } };
export const UpcomingOnly: Story = { parameters: { scenario: 'upcoming-only' } };
export const CrossMidnightAndPointMarkers: Story = { parameters: { scenario: 'cross-midnight' } };
export const Empty: Story = { parameters: { scenario: 'empty' } };
export const ElapsedOnly: Story = { parameters: { scenario: 'elapsed' } };
export const Loading: Story = { parameters: { scenario: 'loading' } };
export const Refreshing: Story = { parameters: { scenario: 'refreshing' } };
export const ErrorRetry: Story = { parameters: { scenario: 'error' } };
export const CachedRefreshError: Story = { parameters: { scenario: 'cached-error' } };
export const PartialSourcesFailure: Story = { parameters: { scenario: 'partial' } };
export const SourceLimit: Story = { parameters: { scenario: 'source-limit' } };
export const NoIdentity: Story = { parameters: { scenario: 'no-identity' } };
export const AccessDenied: Story = { parameters: { scenario: 'denied' } };
export const ManyRowsNarrowViewport: Story = { parameters: { scenario: 'many-rows' } };
export const IdentityAndDayChange: Story = { parameters: { scenario: 'identity-change' } };
