/**
 * Server-state invalidation dispatcher — the single owner of `invalidateQueries` for the
 * pilot query cache (plan §3.3).
 * server-state 失效 dispatcher —— 试点 query cache 中 `invalidateQueries` 的唯一 owner（§3.3）。
 *
 * Event adapters and components MUST NOT call `invalidateQueries`/`setQueryData` directly;
 * they only emit typed invalidation intents. Mutation lifecycle cache helpers may patch
 * (`setQueryData`) under the explicit allowlist in each pilot composable.
 * 事件适配器与组件不得直接调用 `invalidateQueries`/`setQueryData`，只发出 typed invalidation intent；
 * 只有 mutation lifecycle cache helper 可按规定 allowlist 使用 `setQueryData`。
 *
 * Behaviors (frozen):
 * - intents in the same JavaScript turn are merged by identity + target + projection;
 * - repeated events carrying a stable `dedupeKey` are suppressed by a bounded per-runtime LRU;
 * - active queries are refetched once; inactive queries are only marked stale;
 * - empty or mismatched identity fails closed (never degrades to a global key).
 */

import type { QueryClient, QueryKey } from '@tanstack/vue-query';
import {
  goalHomeQueryKeys,
  labelCatalogQueryKeys,
  notificationQueryKeys,
  plannerOwnerQueryKeys,
  recentKnowledgeQueryKeys,
  routineUpcomingQueryKeys,
  scheduleCalendarQueryKeys,
  taskOccurrenceQueryKeys,
  taskPlanQueryKeys,
} from './query-keys';

/**
 * Typed invalidation intent produced by mutation lifecycles and realtime adapters.
 * 由 mutation lifecycle 与实时适配器产生的 typed invalidation intent（冻结于 §3.3）。
 */
export type ServerStateInvalidation =
  | {
      target: 'notification';
      identityScope: string;
      source: 'mutation' | 'event-bus' | 'sse' | 'powersync' | 'reconnect';
      entityId?: string;
      dedupeKey?: string;
    }
  | {
      target: 'task-plan';
      identityScope: string;
      source: 'mutation' | 'powersync' | 'reconnect';
      projection?: 'all' | 'lists' | 'details';
      entityId?: string;
      dedupeKey?: string;
    }
  | {
      target: 'routine-upcoming' | 'task-occurrence' | 'schedule-calendar';
      identityScope: string;
      source: 'mutation' | 'powersync' | 'reconnect';
      entityId?: string;
      dedupeKey?: string;
    }
  | {
      target: 'goal-home';
      identityScope: string;
      source: 'mutation' | 'powersync' | 'reconnect';
      entityId?: string;
      dedupeKey?: string;
    }
  | {
      target: 'label-catalog';
      identityScope: string;
      source: 'mutation' | 'powersync' | 'reconnect';
      entityId?: string;
      dedupeKey?: string;
    };

/**
 * Post-flush invalidation event for mounted consumers that hold a copied owner read.
 * 供已挂载消费者使用的失效事件（消费方需重新读取当前 range）。
 */
export interface ServerStateInvalidated {
  target: ServerStateInvalidation['target'];
  identityScope: string;
}

/**
 * Dispatcher public interface: `invalidate` for intents, `subscribe` for post-flush
 * consumers, `clearIdentity` on identity change.
 * Dispatcher 公共接口：`invalidate` 处理 intent；`subscribe` 通知已挂载消费者；
 * identity 变化时 `clearIdentity`。
 */
export interface ServerStateInvalidationDispatcher {
  invalidate(intent: ServerStateInvalidation): Promise<void>;
  subscribe(listener: (event: ServerStateInvalidated) => void): () => void;
  clearIdentity(identityScope: string): void;
}

/** Options for the dispatcher factory. 构造 dispatcher 的选项。 */
export interface ServerStateInvalidationDispatcherOptions {
  /** Bounded dedupe LRU size (default 256). 有界去重 LRU 容量（默认 256）。 */
  dedupeLimit?: number;
}

/**
 * Create the dispatcher bound to a QueryClient.
 * 创建绑定到指定 QueryClient 的 dispatcher。
 */
export function createServerStateInvalidationDispatcher(
  queryClient: QueryClient,
  options: ServerStateInvalidationDispatcherOptions = {},
): ServerStateInvalidationDispatcher {
  const dedupeLimit = options.dedupeLimit ?? 256;

  // Bounded per-runtime dedupe LRU (insertion order Map). 有界 per-runtime 去重 LRU。
  const dedupeKeys = new Map<string, true>();

  // Same-turn intent queue, flushed on a microtask. 同一 turn 的 intent 队列。
  let pendingBatch: { intent: ServerStateInvalidation; resolve: () => void }[] = [];
  let flushScheduled = false;

  // Post-flush consumers (mounted Planner / capsule owner reads). 失效后消费者。
  const listeners = new Set<(event: ServerStateInvalidated) => void>();

  function isValidIdentity(identityScope: string): boolean {
    return typeof identityScope === 'string' && identityScope.length > 0;
  }

  function recordDedupe(key: string): boolean {
    if (dedupeKeys.has(key)) return false;
    dedupeKeys.set(key, true);
    if (dedupeKeys.size > dedupeLimit) {
      const oldest = dedupeKeys.keys().next().value;
      if (oldest !== undefined) dedupeKeys.delete(oldest);
    }
    return true;
  }

  function mergeBatch(intents: ServerStateInvalidation[]): ServerStateInvalidation[] {
    const buckets = new Map<string, ServerStateInvalidation>();
    for (const intent of intents) {
      const bucketKey = `${intent.target}:${intent.identityScope}:${'projection' in intent ? (intent.projection ?? '') : ''}`;
      const existing = buckets.get(bucketKey);
      if (!existing) {
        buckets.set(bucketKey, intent);
        continue;
      }
      // Merge entityIds: keep the single id only when all merged intents share it.
      if (existing.entityId !== intent.entityId) {
        delete existing.entityId;
      }
      if (existing.dedupeKey === undefined) existing.dedupeKey = intent.dedupeKey;
    }
    return [...buckets.values()];
  }

  function notificationIntentKeys(
    intent: Extract<ServerStateInvalidation, { target: 'notification' }>,
  ): QueryKey[] {
    // mark-all / batch delete (mutation without an entity) clears the whole identity root.
    // mark-all / batch delete（无 entityId 的 mutation）失效整个 identity root。
    if (intent.source === 'mutation' && intent.entityId === undefined) {
      return [notificationQueryKeys.identity(intent.identityScope)];
    }
    const keys: QueryKey[] = [
      notificationQueryKeys.lists(intent.identityScope),
      notificationQueryKeys.unread(intent.identityScope),
      notificationQueryKeys.attention(intent.identityScope),
    ];
    if (intent.entityId !== undefined) {
      keys.push(notificationQueryKeys.detail(intent.identityScope, intent.entityId));
    }
    return keys;
  }

  function taskPlanIntentKeys(
    intent: Extract<ServerStateInvalidation, { target: 'task-plan' }>,
  ): QueryKey[] {
    const scope = intent.identityScope;
    const projection = intent.projection ?? 'all';
    const keys: QueryKey[] = [];
    if (projection === 'lists') {
      keys.push(taskPlanQueryKeys.lists(scope));
    } else if (projection === 'details') {
      keys.push(taskPlanQueryKeys.details(scope));
    } else {
      // 'all' — but mutation semantics differ: mutations must not invalidate the whole details
      // prefix (only the known entity's detail, added below). Non-mutation 'all' (powersync) does.
      // mutation 语义不同：只失效 lists（详情只按已知 entity 单独失效），非 mutation 的
      // 'all'（powersync 表变化）才整段失效 details prefix。
      keys.push(taskPlanQueryKeys.lists(scope));
      if (intent.source !== 'mutation') {
        keys.push(taskPlanQueryKeys.details(scope));
      }
    }
    if (intent.entityId !== undefined) {
      keys.push(taskPlanQueryKeys.detail(scope, intent.entityId));
    }
    return keys;
  }

  function intentKeys(intent: ServerStateInvalidation): QueryKey[] {
    if (intent.target === 'notification') return notificationIntentKeys(intent);
    if (intent.target === 'label-catalog') {
      // One identity-scoped catalog; label or link table changes go stale it.
      // 身份作用域的单一标签目录；标签或其关联表变更后整段目录失效。
      return [labelCatalogQueryKeys.identity(intent.identityScope)];
    }
    if (intent.target === 'goal-home') {
      // Goal date markers are a second copied projection of the same owner
      // facts; the Planner goals cache must go stale with the summary.
      return [
        goalHomeQueryKeys.identity(intent.identityScope),
        plannerOwnerQueryKeys.goals(intent.identityScope),
      ];
    }
    if (intent.target === 'task-occurrence')
      return [taskOccurrenceQueryKeys.identity(intent.identityScope)];
    if (intent.target === 'schedule-calendar')
      return [scheduleCalendarQueryKeys.identity(intent.identityScope)];
    if (intent.target === 'task-plan') return taskPlanIntentKeys(intent);
    // Every cached range belongs to one owner projection; all become stale, active
    // consumers re-read their current range through `subscribe`.
    // 所有已缓存 range 同属一个 owner 投影：全部标 stale，活跃消费者经 `subscribe` 重读当前 range。
    return [routineUpcomingQueryKeys.identity(intent.identityScope)];
  }

  async function flush(): Promise<void> {
    flushScheduled = false;
    const batch = pendingBatch;
    pendingBatch = [];
    if (batch.length === 0) return;

    // Plan writes may create, reschedule or retire occurrences. Expand here so
    // local mutations, sync and reconnect share one read per changed projection.
    const intents = batch.map(({ intent }) => intent);
    for (const { intent } of batch) {
      if (intent.target === 'task-plan' && (intent.projection ?? 'all') === 'all') {
        intents.push({
          target: 'task-occurrence',
          identityScope: intent.identityScope,
          source: intent.source,
        });
      }
    }
    const merged = mergeBatch(intents);
    const keys = new Set<string>();
    const events = new Map<string, ServerStateInvalidated>();
    for (const intent of merged) {
      for (const key of intentKeys(intent)) {
        // Imperative fetchQuery readers must not join a pre-commit read.
        if (
          intent.target === 'goal-home' ||
          intent.target === 'task-occurrence' ||
          intent.target === 'schedule-calendar'
        ) {
          await queryClient.cancelQueries({ queryKey: key });
        }
        keys.add(JSON.stringify(key));
      }
      events.set(`${intent.target}:${intent.identityScope}`, {
        target: intent.target,
        identityScope: intent.identityScope,
      });
    }

    for (const serialized of keys) {
      const queryKey = JSON.parse(serialized) as QueryKey;
      await queryClient.invalidateQueries({ queryKey, refetchType: 'active' });
    }

    for (const event of events.values()) {
      for (const listener of [...listeners]) {
        try {
          listener(event);
        } catch (cause) {
          // A consumer refresh failure must never break the authority flush.
          console.warn('[server-state] invalidation listener failed', cause);
        }
      }
    }

    for (const entry of batch) entry.resolve();
  }

  function scheduleFlush(): void {
    if (flushScheduled) return;
    flushScheduled = true;
    queueMicrotask(() => {
      void flush();
    });
  }

  return {
    async invalidate(intent: ServerStateInvalidation): Promise<void> {
      if (!isValidIdentity(intent.identityScope)) {
        // Fail closed: no global fallback for empty/mismatched identity.
        console.warn('[server-state] invalidation skipped: empty identityScope');
        return;
      }
      if (intent.dedupeKey !== undefined) {
        const dedupeKey = `${intent.target}:${intent.identityScope}:${intent.dedupeKey}`;
        if (!recordDedupe(dedupeKey)) {
          return; // Duplicate event suppressed by the bounded LRU.
        }
      }
      const promise = new Promise<void>((resolve) => {
        pendingBatch.push({ intent, resolve });
      });
      scheduleFlush();
      return promise;
    },

    subscribe(listener: (event: ServerStateInvalidated) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    clearIdentity(identityScope: string): void {
      // Remove pilot keys for this identity only; other identities stay intact.
      for (const key of [
        notificationQueryKeys.identity,
        taskPlanQueryKeys.identity,
        taskOccurrenceQueryKeys.identity,
        scheduleCalendarQueryKeys.identity,
        plannerOwnerQueryKeys.identity,
        goalHomeQueryKeys.identity,
        recentKnowledgeQueryKeys.identity,
        routineUpcomingQueryKeys.identity,
        labelCatalogQueryKeys.identity,
      ]) {
        queryClient.removeQueries({ queryKey: key(identityScope) });
      }
      // Drop dedupe records for this identity so a re-login can re-process events.
      for (const dedupeKey of dedupeKeys.keys()) {
        if (dedupeKey.includes(`:${identityScope}:`)) dedupeKeys.delete(dedupeKey);
      }
    },
  };
}
