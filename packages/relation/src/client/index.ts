import type { IResultHttpClient } from '@memoflow/http-client';
import type { IResultIpcClient } from '@memoflow/ipc-client';
import { fail } from '@memoflow/transport-contracts/result';
import { RelationChannels } from '@memoflow/desktop-contracts';
import type { GoalKnowledgeClientPort } from '@memoflow/relation-contracts';

export type { GoalKnowledgeClientPort } from '@memoflow/relation-contracts';

export function createGoalKnowledgeHttpClient(
  httpClient: IResultHttpClient,
): GoalKnowledgeClientPort {
  return {
    linkGoalKnowledge: (request) => httpClient.post('/goal-knowledge', request),
    unlinkGoalKnowledge: (request) => httpClient.delete('/goal-knowledge', { data: request }),
    listGoalKnowledge: ({ goalId }) =>
      httpClient.get(`/goal-knowledge/${encodeURIComponent(goalId)}`),
    listGoalsForKnowledge: (request) => httpClient.post('/goal-knowledge/reverse', request),
    // Local Vault identity lives on the Desktop host; the Web facade stays read-only.
    bindGoalKnowledgeNote: async () =>
      fail({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Goal Knowledge note binding is only available in the Desktop app',
      }),
    listKnowledgeSubjectLinks: async () =>
      fail({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Knowledge note links are only readable from the Desktop Local Vault',
      }),
  };
}

export function createGoalKnowledgeIpcClient(ipcClient: IResultIpcClient): GoalKnowledgeClientPort {
  return {
    linkGoalKnowledge: (request) => ipcClient.invoke(RelationChannels.GOAL_KNOWLEDGE_LINK, request),
    unlinkGoalKnowledge: (request) =>
      ipcClient.invoke(RelationChannels.GOAL_KNOWLEDGE_UNLINK, request),
    listGoalKnowledge: (request) => ipcClient.invoke(RelationChannels.GOAL_KNOWLEDGE_LIST, request),
    listGoalsForKnowledge: (request) =>
      ipcClient.invoke(RelationChannels.GOAL_KNOWLEDGE_REVERSE_LIST, request),
    bindGoalKnowledgeNote: (request) =>
      ipcClient.invoke(RelationChannels.GOAL_KNOWLEDGE_BIND, request),
    listKnowledgeSubjectLinks: (request) =>
      ipcClient.invoke(RelationChannels.GOAL_KNOWLEDGE_SUBJECTS, request),
  };
}
