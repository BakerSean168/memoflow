import type { MastraDBMessage } from '@mastra/core/agent';
import { projectAssistantToolActivities } from './assistant-activity-detail';

/** Match Mastra stores: content may already be serialized, and createdAt is optional at runtime. */
export function serializeContent(content: MastraDBMessage['content'] | string): string {
  if (typeof content === 'string') return content;
  // Store the same bounded, redacted projection delivered on the wire. Native
  // tool invocations remain Mastra's authority for model context and resumption.
  const activities = projectAssistantToolActivities(content);
  return JSON.stringify(
    activities.length
      ? {
          ...content,
          metadata: {
            ...content.metadata,
            memoFlowRuntime: {
              ...(content.metadata?.memoFlowRuntime &&
              typeof content.metadata.memoFlowRuntime === 'object'
                ? content.metadata.memoFlowRuntime
                : {}),
              toolActivities: activities,
            },
          },
        }
      : content,
  );
}

export function requestedTimestamp(createdAt: Date | string | number | undefined | null): number {
  const time = createdAt == null ? Number.NaN : new Date(createdAt).getTime();
  return Number.isFinite(time) ? time : Date.now();
}
