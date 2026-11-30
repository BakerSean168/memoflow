/**
 * MSW Handlers - Notification Module
 *
 * Paths match the actual HTTP adapter:
 *   - NotificationHttpAdapter: /api/v1/notifications
 */

import { http, HttpResponse } from 'msw';
import {
  createMockNotification,
  createMockNotificationList,
} from '@memoflow/notification-contracts/test-support/notification.mock';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api/v1';
const BASE = `${API_BASE}/notifications`;

type MockNotificationOverrides = NonNullable<Parameters<typeof createMockNotification>[0]>;
type NotificationId = NonNullable<MockNotificationOverrides['id']>;

const toNotificationId = (value: string | readonly string[] | undefined): NotificationId =>
  (Array.isArray(value) ? value[0] : (value ?? '')) as NotificationId;

export const notificationHandlers = [
  // GET /notifications — list notifications
  http.get(BASE, () => {
    const notifications = createMockNotificationList(15);
    return HttpResponse.json({
      ok: true,
      code: 200,
      message: 'Success',
      data: {
        notifications,
        total: notifications.length,
        page: 1,
        pageSize: 20,
        hasMore: false,
        nextAttentionAt: null,
        cleanupEligibleCount: 0,
      },
      timestamp: Date.now(),
    });
  }),

  // POST /notifications — create notification
  http.post(BASE, async ({ request }) => {
    const body = (await request.json()) as Record<string, unknown>;
    return HttpResponse.json(
      {
        ok: true,
        code: 200,
        message: 'Created',
        data: createMockNotification(body),
        timestamp: Date.now(),
      },
      { status: 201 },
    );
  }),

  // GET /notifications/unread-count
  http.get(`${BASE}/unread-count`, () => {
    return HttpResponse.json({
      ok: true,
      code: 200,
      message: 'Success',
      data: { count: Math.floor(Math.random() * 20) },
      timestamp: Date.now(),
    });
  }),

  // PATCH /notifications/read-all — mark all as read
  http.patch(`${BASE}/read-all`, () => {
    return HttpResponse.json({
      ok: true,
      code: 200,
      message: 'All marked as read',
      data: { ok: true, count: 5 },
      timestamp: Date.now(),
    });
  }),

  // POST /notifications/cleanup
  http.post(`${BASE}/cleanup`, () => {
    return HttpResponse.json({
      ok: true,
      code: 200,
      message: 'Cleared processed notifications',
      data: { deletedCount: 0 },
      timestamp: Date.now(),
    });
  }),

  // POST /notifications/actions — execute a typed Notification action.
  http.post(`${BASE}/actions`, async ({ request }) => {
    const body = (await request.json()) as {
      notificationId?: string;
      actionKey?: string;
    };
    const notificationId = body.notificationId ?? 'notification-1';
    const actionKey = body.actionKey ?? 'complete';
    const isSnooze = actionKey.startsWith('snooze');

    return HttpResponse.json({
      ok: true,
      code: 200,
      message: 'Action executed',
      data: {
        interaction: {
          id: `interaction-${notificationId}-${actionKey}`,
          idempotencyKey: `notification:${notificationId}:action:${actionKey}`,
          identityId: 'mock-identity',
          notificationId,
          actionKey,
          actionKind: 'owner-command',
          occurredAt: Date.now(),
          commandReceiptId: `routine-interaction-${actionKey}`,
          outcome: 'accepted',
        },
        action: {
          kind: 'owner-command',
          actionKey,
          labelKey: isSnooze ? 'routine.action.snooze10m' : 'routine.action.complete',
          owner: { type: 'routine-occurrence', id: 'mock-occurrence' },
          commandKey: isSnooze ? 'routine.snooze' : 'routine.complete',
          input: {
            routineId: 'mock-routine',
            occurrenceKey: 'mock-occurrence',
            ...(isSnooze ? { durationMs: 600_000 } : {}),
          },
        },
      },
      timestamp: Date.now(),
    });
  }),

  // PATCH /notifications/:id/read — mark as read
  http.patch(`${BASE}/:id/read`, ({ params }) => {
    return HttpResponse.json({
      ok: true,
      code: 200,
      message: 'Marked as read',
      data: createMockNotification({
        id: toNotificationId(params.id),
        isRead: true,
        readAt: Date.now(),
      }),
      timestamp: Date.now(),
    });
  }),

  // GET /notifications/:id
  http.get(`${BASE}/:id`, ({ params }) => {
    return HttpResponse.json({
      ok: true,
      code: 200,
      message: 'Success',
      data: createMockNotification({ id: toNotificationId(params.id) }),
      timestamp: Date.now(),
    });
  }),
];
