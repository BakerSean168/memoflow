import type { ConversationEventSource } from '../../server/domain/repositories/conversation-events.port';
import type { Request, RequestHandler, Router } from 'express';
import { createHttpResponseBuilder } from '@memoflow/utils/result';
import type { IConversationAttentionPort } from '../../server/application/ports/conversation-attention.port';
import { workspaceEventStream } from '../../server/transport/workspace-event-stream';
import { once } from 'node:events';
import { readAiExpressEnvelopeMeta } from '../../shared/express-execution-context';

interface AssistantStreamRouteDependencies {
  readonly attentionPort: IConversationAttentionPort | null;
  readonly conversationEvents?: ConversationEventSource;
}

/** Host-owned identity shared by every AI runtime surface module. */
export function authenticatedIdentity(req: Request): string | undefined {
  return (req as Request & { user?: { identityId?: string } }).user?.identityId;
}

/**
 * AI runtime transport for HTTP hosts.
 *
 * Web exposes no built-in Assistant execution, so start/history/ask-user
 * endpoints fail closed. The Workspace event stream and attention projection
 * remain live because they read product state, not a model runtime.
 */
export function registerAIAssistantStreamRoutes(
  router: Router,
  deps: AssistantStreamRouteDependencies,
  auth: RequestHandler,
): void {
  const { attentionPort, conversationEvents } = deps;

  router.get('/workspace/sse', auth, async (req, res) => {
    const responseBuilder = createHttpResponseBuilder(readAiExpressEnvelopeMeta(req));
    const identityId = authenticatedIdentity(req);
    if (!identityId) {
      res.status(401).json(responseBuilder.unauthorized('未授权，请登录'));
      return;
    }
    const cursor = req.header('Last-Event-ID') ?? req.query.cursor;
    if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 2048)) {
      res.status(400).json(responseBuilder.error('VALIDATION_ERROR', 'Invalid workspace cursor'));
      return;
    }
    try {
      await attentionPort?.events?.init();
      await conversationEvents?.init();
    } catch {
      res
        .status(503)
        .json(responseBuilder.error('SERVICE_UNAVAILABLE', 'Workspace events unavailable'));
      return;
    }
    if (!attentionPort?.events && !conversationEvents) {
      res
        .status(503)
        .json(responseBuilder.error('SERVICE_UNAVAILABLE', 'Workspace events unavailable'));
      return;
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    const controller = new AbortController();
    const close = () => controller.abort();
    req.on('aborted', close);
    res.on('close', close);
    const heartbeat = setInterval(() => {
      if (!res.writableEnded && !res.write(': heartbeat\n\n')) close();
    }, 15_000);
    try {
      for await (const event of workspaceEventStream({
        source: null,
        attention: attentionPort?.events,
        conversations: conversationEvents,
        identityId,
        cursor,
        signal: controller.signal,
      })) {
        if (controller.signal.aborted || res.writableEnded) break;
        if (
          !res.write(`id: ${event.cursor}\nevent: workspace\ndata: ${JSON.stringify(event)}\n\n`)
        ) {
          await once(res, 'drain', { signal: controller.signal });
        }
      }
    } catch {
      /* Disconnects recover through the persisted cursor, never a fabricated business failure. */
    } finally {
      clearInterval(heartbeat);
      close();
      req.removeListener('aborted', close);
      res.removeListener('close', close);
      if (!res.writableEnded) res.end();
    }
  });

  for (const path of ['/assistant/sse', '/assistant/history', '/assistant/ask-user/pending']) {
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
}
