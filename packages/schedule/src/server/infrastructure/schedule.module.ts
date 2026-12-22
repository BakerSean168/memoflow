/**
 * Planner/Calendar composition root.
 *
 * Temporal Engine worker state, invocation attempts, and queueing live in
 * @memoflow/scheduler. This module owns CalendarEntry product state plus the
 * Calendar reliability workers (rebuild/outbox delivery).
 */

import type { IScheduleRepository } from '../domain';
import {
  createSchedulePortableCapability,
  type ScheduleApplicationPort,
  type ScheduleEventApplicationPort,
  type SchedulePortableCapability,
} from '../application';
import {
  ScheduleRebuildWorkerService,
  ScheduleRebuildWorkerRuntime,
} from '../application/services/schedule-rebuild-worker-service';
import {
  ScheduleDomainEventPublisherService,
  ScheduleDomainEventPublisherRuntime,
} from '../application/services/schedule-domain-event-publisher';
import type { LeaseCoordinatorPort } from '@memoflow/patterns/lease';
import { ok, fail } from '@memoflow/transport-contracts/result';
import { createEventBusAdapter } from '@memoflow/patterns';
import type { OperationAuditRepository } from '@memoflow/patterns/operations';
import {
  runTimelineQueryWithAudit,
  globalUnifiedOperationMetrics,
} from '@memoflow/patterns/operations';
import { OperationTimelineEntrySchema } from '@memoflow/operations-contracts';
import type { OperationTimelineEntry } from '@memoflow/operations-contracts';
import type { ScheduleRebuildOutboxDTO } from '../domain/repositories/i-schedule-repository';
import { eventBus } from '@memoflow/utils/domain';
import { normalizeContribution } from '@memoflow/utils/shared';

import {
  createScheduleEventApi,
  createScheduleUseCases,
  type ScheduleModuleUseCases,
} from './schedule-event-api';

export { createScheduleUseCases, type ScheduleModuleUseCases } from './schedule-event-api';

export interface ScheduleModuleRuntimeContribution {
  start(): Promise<void> | void;
  stop(): Promise<void> | void;
}

export type ScheduleRuntimeContributionsInput =
  | ScheduleModuleRuntimeContribution
  | readonly ScheduleModuleRuntimeContribution[];

export interface ScheduleModuleDependencies {
  readonly scheduleRepository: IScheduleRepository;
  /**
   * Host-provided fenced-work coordinator. The concrete lease implementation
   * belongs to @memoflow/scheduler; Schedule depends only on the shared port.
   */
  readonly leaseCoordinator: LeaseCoordinatorPort;
  readonly domainEventPublisher?: ScheduleDomainEventPublisherService;
  readonly eventDeliveryLogConsumer?: ScheduleModuleRuntimeContribution;
  readonly runtimeContributions?: ScheduleRuntimeContributionsInput;
  readonly auditRepository?: OperationAuditRepository;
}

export interface ScheduleModuleInstance {
  readonly scheduleRepository: IScheduleRepository;
  readonly portableCapability: SchedulePortableCapability;
  readonly useCases: ScheduleModuleUseCases;
  readonly api: ScheduleApplicationPort;
  readonly eventApi: ScheduleEventApplicationPort;
  readonly eventDeliveryLogConsumer?: ScheduleModuleRuntimeContribution;
  start(): Promise<void>;
  dispose(): Promise<void>;
}

function normalizeRuntimeContributions(
  input?: ScheduleRuntimeContributionsInput,
): readonly ScheduleModuleRuntimeContribution[] {
  return normalizeContribution(input);
}

export function createScheduleModule(
  dependencies: ScheduleModuleDependencies,
): ScheduleModuleInstance {
  const { scheduleRepository, leaseCoordinator } = dependencies;
  const auditRepository = dependencies.auditRepository;
  const workerService = new ScheduleRebuildWorkerService(
    scheduleRepository,
    leaseCoordinator,
    undefined,
    globalUnifiedOperationMetrics,
  );
  const workerRuntime = new ScheduleRebuildWorkerRuntime(workerService);
  const domainEventPublisher =
    dependencies.domainEventPublisher ??
    new ScheduleDomainEventPublisherService(
      scheduleRepository,
      leaseCoordinator,
      createEventBusAdapter(eventBus),
    );
  const publisherRuntime = new ScheduleDomainEventPublisherRuntime(domainEventPublisher);
  const eventDeliveryLogConsumer = dependencies.eventDeliveryLogConsumer;
  const runtimeContributions = [
    workerRuntime,
    publisherRuntime,
    ...(eventDeliveryLogConsumer ? [eventDeliveryLogConsumer] : []),
    ...normalizeRuntimeContributions(dependencies.runtimeContributions),
  ];
  const useCases = createScheduleUseCases(dependencies);
  let started = false;
  const startedRuntimes: ScheduleModuleRuntimeContribution[] = [];

  const api: ScheduleApplicationPort = {
    queryRebuildTimeline: async (ctx) => {
      if (!auditRepository) {
        return fail({
          code: 'FAIL_CLOSED',
          message:
            '[FAIL-CLOSED] schedule rebuild timeline requires an explicit auditRepository dependency (timeline_query audit is mandatory).',
        });
      }
      const { entries } = await runTimelineQueryWithAudit({
        repository: auditRepository,
        source: 'schedule-rebuild',
        actorIdentityId: ctx.identityId,
        filters: { limit: 100 },
        query: () => scheduleRepository.fetchRebuildTimeline(ctx.identityId, 100),
      });
      return ok(entries.map(mapRebuildOutboxToTimelineEntry));
    },
    replayRebuildOutbox: async (operationId, ctx) => {
      if (!auditRepository) {
        return fail({
          code: 'FAIL_CLOSED',
          message:
            '[FAIL-CLOSED] schedule rebuild replay requires an explicit auditRepository dependency.',
        });
      }
      try {
        if (!scheduleRepository.replayRebuildOutboxWithAudit) {
          return fail({
            code: 'FAIL_CLOSED',
            message:
              '[FAIL-CLOSED] schedule rebuild replay requires a repository implementing atomic replayRebuildOutboxWithAudit (state + audit in one transaction).',
          });
        }
        const dto = await scheduleRepository.replayRebuildOutboxWithAudit(
          { identityId: ctx.identityId, operationId },
          {
            actorIdentityId: ctx.identityId,
            source: 'schedule-rebuild',
            operationId,
            action: 'replay',
          },
          auditRepository,
        );
        return ok(mapRebuildOutboxToTimelineEntry(dto));
      } catch (err) {
        return fail({
          code: 'NOT_FOUND',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
    getOperationAudit: async (ctx) => {
      if (!auditRepository) {
        return fail({
          code: 'FAIL_CLOSED',
          message:
            '[FAIL-CLOSED] schedule operation audit requires an explicit auditRepository dependency.',
        });
      }
      return ok(await auditRepository.listByActor({ identityId: ctx.identityId }));
    },
  };

  return {
    scheduleRepository,
    portableCapability: createSchedulePortableCapability(scheduleRepository),
    useCases,
    api,
    eventApi: createScheduleEventApi(useCases),
    eventDeliveryLogConsumer,
    async start() {
      if (started) return;
      try {
        for (const runtime of runtimeContributions) {
          await runtime.start();
          startedRuntimes.push(runtime);
        }
      } catch (error) {
        for (const runtime of [...startedRuntimes].reverse()) await runtime.stop();
        startedRuntimes.length = 0;
        throw error;
      }
      started = true;
    },
    async dispose() {
      if (!started) return;
      for (const runtime of [...startedRuntimes].reverse()) await runtime.stop();
      startedRuntimes.length = 0;
      started = false;
    },
  };
}

function mapRebuildOutboxToTimelineEntry(item: ScheduleRebuildOutboxDTO): OperationTimelineEntry {
  const entry: OperationTimelineEntry = {
    source: 'schedule-rebuild',
    operationId: item.id,
    status: normalizeRebuildStatus(item.status),
    failureReason: item.lastError ?? null,
    attempts: item.attempts ?? 0,
    nextRetryAt: item.nextAttemptAt ? item.nextAttemptAt.toISOString() : null,
    replayable: item.status === 'failed',
    updatedAt: (item.processedAt ?? item.createdAt).toISOString(),
  };
  return OperationTimelineEntrySchema.parse(entry);
}

function normalizeRebuildStatus(
  status: string,
):
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'skipped'
  | 'failed'
  | 'retryable'
  | 'dead_letter'
  | 'cancelled' {
  switch (status) {
    case 'processing':
      return 'running';
    case 'completed':
      return 'succeeded';
    case 'retry':
      return 'retryable';
    case 'failed':
      return 'dead_letter';
    default:
      return 'pending';
  }
}
