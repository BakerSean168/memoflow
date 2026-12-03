import type { RequestHandler, Router } from 'express';
import { createHttpResponseBuilder } from '@memoflow/utils/result';
import { readAiExpressEnvelopeMeta } from '../../shared/express-execution-context';
import { authenticatedIdentity } from './ai-assistant-stream.routes';

/** Built-in usage is retired with the BYOA-only cutover; Web fails closed. */
export function registerAIUsageRoutes(router: Router, auth: RequestHandler): void {
  router.post('/usage', auth, (req, res) => {
    const responseBuilder = createHttpResponseBuilder(readAiExpressEnvelopeMeta(req));
    const identityId = authenticatedIdentity(req);
    if (!identityId) {
      res.status(401).json(responseBuilder.unauthorized('未授权，请登录'));
      return;
    }
    res.status(503).json(responseBuilder.error('SERVICE_UNAVAILABLE', 'AI runtime unavailable'));
  });
}
