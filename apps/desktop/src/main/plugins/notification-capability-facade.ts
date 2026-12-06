import {
  NotificationCategory,
  NotificationChannelType,
  NotificationRequestedSchema,
  NotificationType,
  type NotificationRequestedOutboxInput,
  type NotificationRequestedWriterPort,
} from '@memoflow/notification-contracts';
import {
  buildIdempotencyKeyString,
  type BusinessOperationReceipt,
} from '@memoflow/reliable-messaging-contracts';
import { BusinessCapabilityError } from './business-capability-catalog';

/** Host-owned attribution. A plugin can only notify as itself. */
export interface NotificationCapabilityOwner {
  readonly pluginId: string;
  readonly identityId: string;
}

/** Plain-text plugin notification. No caller-chosen channels, actions or links. */
export interface EmitSelfInput {
  readonly title: string;
  readonly content: string;
}

/** Same title bound as the notification API's create DTO. */
const TITLE_MAX_LENGTH = 200;
/** The only content bound the notification contracts declare (portable-v3). */
const CONTENT_MAX_LENGTH = 10_000;
/** Host default plugin workflow; unknown keys fail safe to InApp-only delivery. */
const PLUGIN_WORKFLOW_KEY = 'plugin.notification';
const ALLOWED_FIELDS = new Set(['title', 'content']);

function requireText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string') throw new BusinessCapabilityError('INVALID_INPUT', field);
  const text = value.trim();
  if (!text) throw new BusinessCapabilityError('INVALID_INPUT', field);
  if (text.length > maxLength) throw new BusinessCapabilityError('INVALID_INPUT', field);
  return text;
}

/**
 * Binds the notification owner's durable NotificationRequested writer to one
 * plugin's own identity. The facade fixes attribution and presentation to the
 * host's plugin-notification shape; envelope validation and durable enqueue
 * stay in the notification module and its writer port.
 */
export function createNotificationCapabilityFacade(
  writer: NotificationRequestedWriterPort,
  owner: NotificationCapabilityOwner,
) {
  return Object.freeze({
    async emitSelf(input: EmitSelfInput): Promise<BusinessOperationReceipt> {
      if (typeof input !== 'object' || input === null || Array.isArray(input))
        throw new BusinessCapabilityError('INVALID_INPUT', 'input');
      for (const field of Object.keys(input)) {
        if (!ALLOWED_FIELDS.has(field)) throw new BusinessCapabilityError('INVALID_INPUT', field);
      }
      const record = input as unknown as Record<string, unknown>;
      const title = requireText(record.title, 'title', TITLE_MAX_LENGTH);
      const content = requireText(record.content, 'content', CONTENT_MAX_LENGTH);

      const occurrenceKey = globalThis.crypto.randomUUID();
      let request: NotificationRequestedOutboxInput;
      try {
        request = {
          operationId: `plugin-notification:${owner.pluginId}:${occurrenceKey}`,
          envelope: NotificationRequestedSchema.parse({
            identityId: owner.identityId,
            // Attribution is fixed to the calling plugin; never caller-supplied.
            source: owner.pluginId,
            occurrenceKey,
            idempotencyKey: buildIdempotencyKeyString({
              identityId: owner.identityId,
              source: owner.pluginId,
              occurrenceKey,
            }),
            workflowKey: PLUGIN_WORKFLOW_KEY,
            topic: PLUGIN_WORKFLOW_KEY,
            content: {
              title,
              content,
              type: NotificationType.Info,
              category: NotificationCategory.Other,
            },
            // No caller-chosen channel; the host default is InApp-only.
            suggestedChannels: [NotificationChannelType.InApp],
          }),
        };
      } catch {
        throw new BusinessCapabilityError('INVALID_INPUT', 'notification');
      }

      try {
        return await writer.enqueueNotificationRequested(request);
      } catch {
        throw new BusinessCapabilityError('INTERNAL', 'Notification enqueue failed');
      }
    },
  });
}
