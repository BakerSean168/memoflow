import type { AIConversationCreatedEvent } from '../domain/events/ai-conversation-created.event';
import type { AIConversationDeletedEvent } from '../domain/events/ai-conversation-deleted.event';
import type { AIConversationStatusChangedEvent } from '../domain/events/ai-conversation-status-changed.event';
import type { AIConversationUpdatedEvent } from '../domain/events/ai-conversation-updated.event';
import type { AIProviderConfigCreatedEvent } from '../domain/events/ai-provider-config-created.event';
import type { AIProviderConfigModelsUpdatedEvent } from '../domain/events/ai-provider-config-models-updated.event';
import type { AIProviderConfigSetDefaultEvent } from '../domain/events/ai-provider-config-set-default.event';

/** AI domain events. */
export type AIEventMap = {
  'ai:conversation-created': AIConversationCreatedEvent;
  'ai:conversation-updated': AIConversationUpdatedEvent;
  'ai:conversation-status-changed': AIConversationStatusChangedEvent;
  'ai:conversation-deleted': AIConversationDeletedEvent;
  'ai:provider-config-created': AIProviderConfigCreatedEvent;
  'ai:provider-config-models-updated': AIProviderConfigModelsUpdatedEvent;
  'ai:provider-config-set-default': AIProviderConfigSetDefaultEvent;
};
