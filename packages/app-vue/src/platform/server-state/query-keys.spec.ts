import { describe, expect, it } from 'vitest';
import {
  canonicalizeNotificationListQuery,
  canonicalizeTaskPlanListQuery,
  isServerStateQueryKey,
  labelCatalogQueryKeys,
  notificationQueryKeys,
  taskPlanQueryKeys,
} from './query-keys';

describe('notificationQueryKeys (plan §3.2 frozen shape)', () => {
  it('builds the frozen key hierarchy', () => {
    expect(notificationQueryKeys.all).toEqual(['server-state', 'notification']);
    expect(notificationQueryKeys.identity('id-1')).toEqual([
      'server-state',
      'notification',
      'id-1',
    ]);
    expect(notificationQueryKeys.lists('id-1')).toEqual([
      'server-state',
      'notification',
      'id-1',
      'list',
    ]);
    expect(notificationQueryKeys.list('id-1', { page: 1, limit: 20 })).toEqual([
      'server-state',
      'notification',
      'id-1',
      'list',
      { page: 1, limit: 20 },
    ]);
    expect(notificationQueryKeys.details('id-1')).toEqual([
      'server-state',
      'notification',
      'id-1',
      'detail',
    ]);
    expect(notificationQueryKeys.detail('id-1', 'n-1')).toEqual([
      'server-state',
      'notification',
      'id-1',
      'detail',
      'n-1',
    ]);
    expect(notificationQueryKeys.unread('id-1')).toEqual([
      'server-state',
      'notification',
      'id-1',
      'unread-count',
    ]);
  });

  it('isolates identities in every key segment', () => {
    const a = notificationQueryKeys.list('identity-a', { page: 1, limit: 20 });
    const b = notificationQueryKeys.list('identity-b', { page: 1, limit: 20 });
    expect(a).not.toEqual(b);
  });

  it('keeps different list params on different keys', () => {
    const page1 = notificationQueryKeys.list('id', { page: 1, limit: 20 });
    const page2 = notificationQueryKeys.list('id', { page: 2, limit: 20 });
    const capsule = notificationQueryKeys.list('id', { page: 1, limit: 10 });
    expect(page1).not.toEqual(page2);
    expect(page1).not.toEqual(capsule);
  });
});

describe('canonicalizeNotificationListQuery', () => {
  it('materializes pagination defaults and drops undefined', () => {
    expect(canonicalizeNotificationListQuery()).toEqual({ page: 1, limit: 20 });
    expect(canonicalizeNotificationListQuery({ page: 2 })).toEqual({ page: 2, limit: 20 });
    expect(canonicalizeNotificationListQuery({ limit: 10 })).toEqual({ page: 1, limit: 10 });
  });

  it('keeps primitive filters in frozen field order', () => {
    const canonical = canonicalizeNotificationListQuery({
      limit: 50,
      isRead: true,
      type: 'Reminder',
      endDate: 200,
      page: 3,
      startDate: 100,
    });
    expect(Object.keys(canonical)).toEqual([
      'page',
      'limit',
      'type',
      'isRead',
      'startDate',
      'endDate',
    ]);
    expect(canonical.startDate).toBe('100');
    expect(canonical.endDate).toBe('200');
  });

  it('rejects nothing at runtime but ignores non-primitive fields at the type boundary', () => {
    const canonical = canonicalizeNotificationListQuery({ page: 1, limit: 20 });
    expect(canonical).not.toHaveProperty('keyword');
  });
});

describe('taskPlanQueryKeys (plan §3.2 frozen shape)', () => {
  it('builds the frozen key hierarchy', () => {
    expect(taskPlanQueryKeys.all).toEqual(['server-state', 'task-plan']);
    expect(taskPlanQueryKeys.identity('id-1')).toEqual(['server-state', 'task-plan', 'id-1']);
    expect(taskPlanQueryKeys.list('id-1', { page: 1, limit: 20 })).toEqual([
      'server-state',
      'task-plan',
      'id-1',
      'list',
      { page: 1, limit: 20 },
    ]);
    expect(taskPlanQueryKeys.detail('id-1', 't-1')).toEqual([
      'server-state',
      'task-plan',
      'id-1',
      'detail',
      't-1',
    ]);
  });

  it('keeps list and detail projections distinct', () => {
    expect(taskPlanQueryKeys.lists('id')).not.toEqual(taskPlanQueryKeys.details('id'));
  });
});

describe('canonicalizeTaskPlanListQuery', () => {
  it('materializes pagination defaults and preserves explicit limit', () => {
    expect(canonicalizeTaskPlanListQuery()).toEqual({ page: 1, limit: 20 });
    expect(canonicalizeTaskPlanListQuery({ limit: 50 })).toEqual({ page: 1, limit: 50 });
  });

  it('normalizes status/labelIdsAll arrays (copy, dedupe, sort) and drops empty arrays', () => {
    const canonical = canonicalizeTaskPlanListQuery({
      page: 1,
      limit: 20,
      status: ['Active', 'Active', 'Paused'],
      labelIdsAll: ['b', 'a', 'b'],
    });
    expect(canonical.status).toEqual(['Active', 'Paused']);
    expect(canonical.labelIdsAll).toEqual(['a', 'b']);

    const empty = canonicalizeTaskPlanListQuery({ status: [], labelIdsAll: [] });
    expect(empty).not.toHaveProperty('status');
    expect(empty).not.toHaveProperty('labelIdsAll');
  });

  it('keeps scalar filters and puts arrays into the frozen field order', () => {
    const canonical = canonicalizeTaskPlanListQuery({
      goalId: 'g-1',
      keyResultId: 'kr-1',
      status: ['Active'],
      page: 2,
      labelIdsAll: ['x'],
      limit: 10,
    });
    expect(Object.keys(canonical)).toEqual([
      'page',
      'limit',
      'status',
      'goalId',
      'keyResultId',
      'labelIdsAll',
    ]);
  });

  it('canonicalizes outcomes without mutating input and treats all archives as unfiltered', () => {
    const outcome: Array<'Succeeded' | 'Failed'> = ['Succeeded', 'Failed', 'Succeeded'];
    const a = canonicalizeTaskPlanListQuery({ outcome, archiveState: 'all' });
    const b = canonicalizeTaskPlanListQuery({ outcome: ['Failed', 'Succeeded'] });
    expect(a).toEqual(b);
    expect(a.outcome).toEqual(['Failed', 'Succeeded']);
    expect(outcome).toEqual(['Succeeded', 'Failed', 'Succeeded']);
    expect(canonicalizeTaskPlanListQuery({ outcome: [], archiveState: 'all' })).toEqual(
      canonicalizeTaskPlanListQuery(),
    );
  });

  it('isolates every outcome and archive filter within identity-scoped list keys', () => {
    const queries = [
      canonicalizeTaskPlanListQuery(),
      ...(['Open', 'Succeeded', 'Failed', 'Abandoned'] as const).map((outcome) =>
        canonicalizeTaskPlanListQuery({ outcome: [outcome] }),
      ),
      ...(['active', 'archived'] as const).map((archiveState) =>
        canonicalizeTaskPlanListQuery({ archiveState }),
      ),
    ];
    const keys = queries.flatMap((query) =>
      ['owner-a', 'owner-b'].map((owner) => JSON.stringify(taskPlanQueryKeys.list(owner, query))),
    );
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('keeps Goal/KR scope in the canonical list identity', () => {
    const goalOnly = canonicalizeTaskPlanListQuery({ goalId: 'g-1' });
    const scoped = canonicalizeTaskPlanListQuery({ goalId: 'g-1', keyResultId: 'kr-1' });
    expect(scoped.keyResultId).toBe('kr-1');
    expect(taskPlanQueryKeys.list('id-1', goalOnly)).not.toEqual(
      taskPlanQueryKeys.list('id-1', scoped),
    );
  });

  it('produces equal keys for semantically equal requests regardless of array order', () => {
    const a = canonicalizeTaskPlanListQuery({ status: ['Active', 'Paused'] });
    const b = canonicalizeTaskPlanListQuery({ status: ['Paused', 'Active'] });
    expect(a).toEqual(b);
  });
});

describe('labelCatalogQueryKeys (#1689 F1-b)', () => {
  it('scopes the label catalog to the identity and participates in server-state keys', () => {
    expect(labelCatalogQueryKeys.all).toEqual(['server-state', 'label-catalog']);
    expect(labelCatalogQueryKeys.identity('id-1')).toEqual([
      'server-state',
      'label-catalog',
      'id-1',
    ]);
    expect(labelCatalogQueryKeys.identity('id-1')).not.toEqual(
      labelCatalogQueryKeys.identity('id-2'),
    );
    expect(isServerStateQueryKey(labelCatalogQueryKeys.identity('id-1'))).toBe(true);
  });
});
