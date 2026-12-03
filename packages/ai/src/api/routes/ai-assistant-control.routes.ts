import type { RequestHandler, Router } from 'express';
import {
  AssistantAttentionListRequestSchema,
  AssistantAttentionListResponseSchema,
  AssistantAttentionAckRequestSchema,
  AssistantAttentionAckResponseSchema,
} from '@memoflow/ai-contracts';
import { createHttpResponseBuilder, formatZodErrors } from '@memoflow/utils/result';
import { readAiExpressEnvelopeMeta } from '../../shared/express-execution-context';
import { toAITransportFailure } from '../../server/transport';
import type { IConversationAttentionPort } from '../../server/application/ports/conversation-attention.port';
import { authenticatedIdentity } from './ai-assistant-stream.routes';

interface AssistantControlRouteDependencies {
  readonly attentionPort: IConversationAttentionPort | null;
}

/**
 * Assistant control transport for HTTP hosts.
 *
 * Conversation mutation endpoints belong to the Desktop BYOA host and fail
 * closed here. Attention projection stays available because it reads product
 * state.
 */
export function registerAIAssistantControlRoutes(
  router: Router,
  deps: AssistantControlRouteDependencies,
  auth: RequestHandler,
): void {
  const { attentionPort } = deps;

  for (const path of ['/assistant/delete', '/assistant/answer', '/assistant/approval']) {
    router.post(path, auth, (req, res) => {
      const responseBuilder = createHttpResponseBuilder(readAiExpressEnvelopeMeta(req));
      const identityId = authenticatedIdentity(req);
      if (!identityId) {
        res.status(401).json(responseBuilder.unauthorized('未授权，请登录'));
        return;
      }
      res.status(503).json(responseBuilder.error('SERVICE_UNAVAILABLE', 'AI runtime unavailable'));
    });
  }

  router.post('/assistant/cancel', auth, (req, res) => {
    const responseBuilder = createHttpResponseBuilder(readAiExpressEnvelopeMeta(req));
    const identityId = authenticatedIdentity(req);
    if (!identityId) {
      res.status(401).json(responseBuilder.unauthorized('未授权，请登录'));
      return;
    }
    res.status(503).json(responseBuilder.error('SERVICE_UNAVAILABLE', 'AI runtime unavailable'));
  });

  router.post('/assistant/attention/list', auth, async (req, res) => {
    const reply = createHttpResponseBuilder(readAiExpressEnvelopeMeta(req));
    const identityId = authenticatedIdentity(req);
    if (!identityId) return void res.status(401).json(reply.unauthorized('Unauthorized'));
    if (!attentionPort)
      return void res.status(503).json(reply.error('SERVICE_UNAVAILABLE', 'Attention unavailable'));
    const parsed = AssistantAttentionListRequestSchema.safeParse(req.body);
    if (!parsed.success || parsed.data.runtimeKind !== 'builtin')
      return void res
        .status(400)
        .json(
          reply.validationError(
            parsed.success
              ? [{ field: 'runtimeKind', code: 'INVALID_FIELD', message: 'Desktop only' }]
              : formatZodErrors(parsed.error.issues),
          ),
        );
    try {
      const items = await attentionPort.list({
        identityId,
        runtimeKind: 'builtin',
        conversationIds: parsed.data.conversationIds,
      });
      res.status(200).json(reply.success(AssistantAttentionListResponseSchema.parse({ items })));
    } catch (error) {
      const failure = toAITransportFailure(error, {
        fallbackCode: 'AI_RUNTIME_ERROR',
        fallbackMessage: 'Attention read failed',
      });
      res.status(failure.statusCode).json(reply.error(failure.code, failure.message));
    }
  });

  router.post('/assistant/attention/ack', auth, async (req, res) => {
    const reply = createHttpResponseBuilder(readAiExpressEnvelopeMeta(req));
    const identityId = authenticatedIdentity(req);
    if (!identityId) return void res.status(401).json(reply.unauthorized('Unauthorized'));
    if (!attentionPort)
      return void res.status(503).json(reply.error('SERVICE_UNAVAILABLE', 'Attention unavailable'));
    const parsed = AssistantAttentionAckRequestSchema.safeParse(req.body);
    if (!parsed.success || parsed.data.runtimeKind !== 'builtin')
      return void res
        .status(400)
        .json(
          reply.validationError(
            parsed.success
              ? [{ field: 'runtimeKind', code: 'INVALID_FIELD', message: 'Desktop only' }]
              : formatZodErrors(parsed.error.issues),
          ),
        );
    try {
      const acknowledged = await attentionPort.acknowledge({ identityId, ...parsed.data });
      res
        .status(200)
        .json(reply.success(AssistantAttentionAckResponseSchema.parse({ acknowledged })));
    } catch (error) {
      const failure = toAITransportFailure(error, {
        fallbackCode: 'AI_RUNTIME_ERROR',
        fallbackMessage: 'Attention acknowledgement failed',
      });
      res.status(failure.statusCode).json(reply.error(failure.code, failure.message));
    }
  });
}
