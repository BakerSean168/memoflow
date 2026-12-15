import type { ArchivedConversationSearch } from '@memoflow/ai-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import { ok, error } from '@memoflow/transport-contracts/result';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import type { IAIConversationRepository } from '../../../domain/repositories/i-ai-conversation-repository';
import type { ConversationListRes } from '@memoflow/ai-contracts';
import { createLogger } from '@memoflow/utils/logger';

const logger = createLogger('ListConversationsUseCase');

/**
 * 获取用户的所有对话（列表视图 - 不包含消息）
 */
export class ListConversationsUseCase {
  constructor(private readonly conversationRepository: IAIConversationRepository) {}

  async execute(
    cx: ExecutionContext,
    page: number = 1,
    limit: number = 20,
    status?: 'Active' | 'Archived',
    search?: ArchivedConversationSearch,
  ): Promise<Result<ConversationListRes>> {
    try {
      const allConversations = search
        ? await this.conversationRepository.searchArchivedTitles(cx.identityId, {
            title: search.archiveTitle,
            limit,
            ...(search.beforeId && search.beforeUpdatedAt !== undefined
              ? { before: { id: search.beforeId, updatedAt: search.beforeUpdatedAt } }
              : {}),
          })
        : (await this.conversationRepository.findByIdentityId(cx.identityId)).filter(
            (item) => !item.deletedAt && (!status || item.status === status),
          );
      const total = search
        ? await this.conversationRepository.countArchivedTitles(cx.identityId, search.archiveTitle)
        : allConversations.length;
      const offset = search ? 0 : (page - 1) * limit;
      const paginatedConversations = allConversations.slice(offset, offset + limit);

      let conversations = paginatedConversations.map((conversation) => conversation.toClientDTO());
      const events = this.conversationRepository.events;
      if (events) {
        await events.init();
        const snapshots = [];
        for (let index = 0; index < conversations.length; index += 100)
          snapshots.push(
            ...(await events.snapshot(
              cx.identityId,
              conversations.slice(index, index + 100).map((item) => String(item.id)),
            )),
          );
        // A deletion between discovery and snapshot must not revive a shell.
        conversations = snapshots;
      }

      logger.info('Conversations listed', {
        identityId: cx.identityId,
        page,
        limit,
        count: conversations.length,
        total,
      });

      return ok({
        data: conversations,
        total,
        page,
        pageSize: limit,
        ...(search ? { archiveSearch: true as const } : {}),
      });
    } catch (err) {
      logger.error('Failed to list conversations', {
        error: err,
        identityId: cx.identityId,
        page,
        limit,
      });
      return error(
        'INTERNAL_ERROR',
        err instanceof Error ? err.message : 'Failed to list conversations',
      );
    }
  }
}
