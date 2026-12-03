import type { ConversationEventSource } from '../../server/domain/repositories/conversation-events.port';
import { Router, type RequestHandler } from 'express';
import type { AIWorkflowRuntimePort } from '../../server/application/ports/workflow-runtime.port';
import type { IConversationAttentionPort } from '../../server/application/ports/conversation-attention.port';
import { registerAIAssistantStreamRoutes } from './ai-assistant-stream.routes';
import { registerAIAssistantControlRoutes } from './ai-assistant-control.routes';
import { registerAIUsageRoutes } from './ai-usage.routes';
import { registerAIWorkflowRoutes } from './ai-workflow.routes';

interface PlatformMiddleware {
  readonly auth: RequestHandler;
}

/**
 * Canonical AI vNext Assistant transport for HTTP hosts.
 *
 * Web composes no Agent execution: built-in conversation start/history and
 * usage endpoints fail closed with SERVICE_UNAVAILABLE, while the Workspace
 * event stream and attention projection remain available. Workflow routes keep
 * their fail-closed contract because the BYOA-only product composes no durable
 * workflow runtime.
 *
 * The surface seams register on this single Router in the original order:
 * stream — GET /workspace/sse, POST /assistant/sse, POST /assistant/history,
 * POST /assistant/ask-user/pending; control — POST /assistant/delete, /answer,
 * /attention/list, /attention/ack, /approval, /cancel; usage — POST /usage;
 * workflow — POST /workflow/start, /resume, /goal-surface-lease, /get, /list,
 * /cancel.
 */
export function registerAIRuntimeRoutes(
  middleware: PlatformMiddleware,
  workflowRuntime: AIWorkflowRuntimePort | null = null,
  attentionPort: IConversationAttentionPort | null = null,
  conversationEvents?: ConversationEventSource,
): Router {
  const router = Router();
  const { auth } = middleware;

  registerAIAssistantStreamRoutes(
    router,
    { workflowRuntime, attentionPort, conversationEvents },
    auth,
  );
  registerAIAssistantControlRoutes(router, { attentionPort }, auth);
  registerAIUsageRoutes(router, auth);
  registerAIWorkflowRoutes(router, { workflowRuntime }, auth);

  return router;
}
