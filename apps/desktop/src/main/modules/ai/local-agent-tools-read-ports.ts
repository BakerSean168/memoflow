/**
 * Owner read ports for the Desktop local-agent tool host.
 *
 * Every port here is a thin projection over the owning domain's PowerSync
 * queries: the local Agent reads through the same owner seams as hosted MCP
 * clients, so an identity can never observe data its owner would refuse.
 */
import { randomBytes } from 'node:crypto';
import type {
  GoalReadPort,
  LabelReadPort,
  NotificationReadPort,
  RelationReadPort,
  RoutineReadPort,
  ScheduleReadPort,
  TaskReadPort,
} from '@memoflow/agent-gateway';
import {
  createRelationNeighborsReader,
  type RelationVisibilityChecker,
} from '@memoflow/agent-gateway/server';
import { KnowledgeDocumentIdSchema } from '@memoflow/repository-contracts';
import { createGoalPowerSyncPageQuery } from '@memoflow/goal';
import { createTaskPowerSyncReadQueries } from '@memoflow/task';
import {
  createRoutineConfigurationQueryService,
  createInMemoryRoutineRuntimeContextStore,
} from '@memoflow/routine/routine-runtime';
import { createRoutinePowerSyncRepositories } from '@memoflow/routine';
import type { NotificationInboxPort } from '@memoflow/notification';
import type { ScheduleEventApplicationPort } from '@memoflow/schedule';
import type { UserTimeContextPort } from '@memoflow/time';
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type { SubjectRef } from '@memoflow/relation-contracts';
import {
  bindNotificationReadPort,
  bindScheduleReadPort,
  isNotificationInbox,
  ownerResult,
} from './local-agent-tools-domains';
import type { DesktopLocalAgentToolsDomains } from './local-agent-tools-domains';

export interface LocalAgentOwnerReadPorts {
  readonly goal: GoalReadPort;
  readonly task: TaskReadPort;
  readonly routine: RoutineReadPort;
  readonly relation?: RelationReadPort;
  readonly relationVisibility: RelationVisibilityChecker;
  readonly notification?: NotificationReadPort;
  readonly notificationInbox?: NotificationInboxPort;
  readonly schedule?: ScheduleReadPort;
  readonly scheduleEventApi?: ScheduleEventApplicationPort;
  readonly labels?: LabelReadPort;
  readonly cursorSecret: string;
}

export function createLocalAgentOwnerReadPorts(
  db: IElectronDatabase,
  time: UserTimeContextPort,
  domains?: DesktopLocalAgentToolsDomains,
): LocalAgentOwnerReadPorts {
  const tasks = createTaskPowerSyncReadQueries(db, time);
  const goals = createGoalPowerSyncPageQuery(db);
  const goal: GoalReadPort = {
    async getGoal(id, cx, budget) {
      return ownerResult(await goals.getGoal(cx.identityId, id, budget));
    },
    async searchGoalPage(query, cx, budget) {
      return ownerResult(await goals.searchGoalPage(cx.identityId, query, budget));
    },
  };
  const task: TaskReadPort = {
    async getTaskPlan(id, cx, budget) {
      return ownerResult(await tasks.getTaskPlan(cx.identityId, id, budget));
    },
    async searchTaskPlans(query, cx, budget) {
      return ownerResult(await tasks.searchTaskPlans(cx.identityId, query, budget));
    },
    async getTaskOccurrence(id, cx, budget) {
      return ownerResult(await tasks.getTaskOccurrence(cx.identityId, id, budget));
    },
    async listTaskOccurrences(query, cx, budget) {
      return ownerResult(await tasks.listTaskOccurrences(cx.identityId, query, budget));
    },
  };
  // Relation visibility reuses the same owner read ports as the tool surface,
  // so an edge is only returned when both ends are readable by this identity.
  const schedule = domains?.schedules ? bindScheduleReadPort(domains.schedules) : undefined;
  const relationVisibility: RelationVisibilityChecker = {
    goal: async (id, cx, budget) => (await goal.getGoal(id, cx, budget)) !== null,
    task: async (id, cx, budget) => (await task.getTaskPlan(id, cx, budget)) !== null,
    note: domains?.relations?.knowledge
      ? async (id, identityId) => {
          const documentId = KnowledgeDocumentIdSchema.safeParse(id);
          if (!documentId.success) return false;
          return (
            (await domains.relations!.knowledge!.resolve(identityId, documentId.data)) !== null
          );
        }
      : undefined,
    // A Schedule is a relation subject only when the owner's Calendar read seam
    // resolves that id; otherwise the edge stays invisible rather than guessed.
    schedule: schedule
      ? async (id, cx, budget) => (await schedule.getSchedule(id, cx, budget)) !== null
      : undefined,
  };
  const relation = domains?.relations
    ? createRelationNeighborsReader({
        relations: {
          forward: (identityId, node) =>
            domains.relations!.service.forward(identityId, node as SubjectRef),
          reverse: (identityId, node) =>
            domains.relations!.service.reverse(identityId, node as SubjectRef),
        },
        visibility: relationVisibility,
      })
    : undefined;
  const routineRepos = createRoutinePowerSyncRepositories(db);
  const defaultRoutineQuery = createRoutineConfigurationQueryService({
    occurrenceTruthStore: routineRepos.routineOccurrenceTruthStore,
    routineProfileStore: routineRepos.routineProfileStore,
    routinePreferencesStore: routineRepos.routinePreferencesStore,
    runtimeContextStore: createInMemoryRoutineRuntimeContextStore(),
    temporaryOverrideStore: routineRepos.routineTemporaryOverrideStore,
    localRuntimeAvailable: true,
  });
  const routineQuery = domains?.routineQuery ?? defaultRoutineQuery;
  const routine: RoutineReadPort = {
    getConfigurationSnapshot: (identityId) => routineQuery.getConfigurationSnapshot(identityId),
    getUpcomingOccurrences: (identityId, query) =>
      routineQuery.getUpcomingOccurrences(identityId, query),
  };
  const notification = domains?.notifications
    ? bindNotificationReadPort(domains.notifications)
    : undefined;
  // Labels are a Profile-local registry; the host supplies the same LabelService
  // the Settings surface uses, so the tool cannot read a second owner.
  const labels = domains?.labels;
  const notificationInbox =
    domains?.notifications && isNotificationInbox(domains.notifications)
      ? domains.notifications
      : undefined;
  // Calendar writes need the owner command seam; a read-only binding cannot
  // silently gain write methods.
  const scheduleEventApi =
    domains?.schedules && 'createEvent' in domains.schedules
      ? (domains.schedules as ScheduleEventApplicationPort)
      : undefined;
  const cursorSecret = randomBytes(32).toString('base64url');
  return {
    goal,
    task,
    routine,
    relation,
    relationVisibility,
    notification,
    notificationInbox,
    schedule,
    scheduleEventApi,
    labels,
    cursorSecret,
  };
}
