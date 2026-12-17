import { ipcMain } from 'electron';
import { AIChannels, type IElectronModuleContext } from '@memoflow/desktop-contracts';
import {
  MemoryServiceSettingsRequestSchemas,
  MemoryServiceSettingsResultSchemas,
  type MemoryServiceSettingsOperation,
  type MemoryServiceSettingsRequest,
  type MemoryServiceSettingsResult,
} from '@memoflow/ai-contracts';
import { fail, ok } from '@memoflow/transport-contracts/result';
import { formatZodErrors } from '@memoflow/utils/result';
import { z } from 'zod';
import { withAuthenticatedValue, type AIElectronHandlerDeps } from './context';

/**
 * Host-owned external MCP memory service settings port (#1673, M19).
 *
 * The desktop composition owns the implementation: it persists services per
 * Profile + identity, keeps credentials in the host secure store and resolves
 * them only at the MCP edge. Every method receives host-derived context
 * (`profileId`, `identityId`), a request key and a caller signal; selectors
 * from the renderer are never trusted as identity.
 */
export interface MemoryServiceSettingsCallContext {
  readonly profileId: string;
  readonly identityId: string;
  readonly signal: AbortSignal;
  /** Opaque per-call key; the port keeps at most one active call per key. */
  readonly requestKey: string;
}

export type MemoryServiceSettingsPort = {
  [K in MemoryServiceSettingsOperation]: (
    context: MemoryServiceSettingsCallContext,
    request: MemoryServiceSettingsRequest<K>,
  ) => Promise<MemoryServiceSettingsResult<K>>;
};

export interface AIElectronMemoryServiceSettingsOptions {
  readonly port?: MemoryServiceSettingsPort | null;
  /** Resolved on each call; null means the caller's Profile is not active. */
  readonly profileId: () => string | null;
}

function isOperation(value: string): value is MemoryServiceSettingsOperation {
  return (
    value === 'list' ||
    value === 'save' ||
    value === 'remove' ||
    value === 'probe' ||
    value === 'bind' ||
    value === 'unbind'
  );
}

const MemoryServiceSettingsEnvelopeSchema = z.strictObject({
  operation: z.string().min(1).max(40),
  request: z.unknown(),
});

const UNAVAILABLE = {
  code: 'SERVICE_UNAVAILABLE',
  message: 'Memory service settings unavailable',
} as const;

function parseRequest<K extends MemoryServiceSettingsOperation>(
  operation: K,
  raw: unknown,
):
  | { readonly success: true; readonly data: MemoryServiceSettingsRequest<K> }
  | { readonly success: false; readonly error: z.ZodError } {
  const schema = MemoryServiceSettingsRequestSchemas[operation] as unknown as z.ZodType<
    MemoryServiceSettingsRequest<K>
  >;
  const parsed = schema.safeParse(raw);
  return parsed.success
    ? { success: true, data: parsed.data }
    : { success: false, error: parsed.error };
}

function parseResult<K extends MemoryServiceSettingsOperation>(
  operation: K,
  raw: unknown,
): MemoryServiceSettingsResult<K> | null {
  const schema = MemoryServiceSettingsResultSchemas[operation] as unknown as z.ZodType<
    MemoryServiceSettingsResult<K>
  >;
  const parsed = schema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

let callCounter = 0;

export function registerMemoryServiceHandlers(
  ctx: IElectronModuleContext,
  deps: AIElectronHandlerDeps,
): void {
  const { installed } = deps;
  const port = deps.memory?.services?.port ?? null;

  ipcMain.handle(AIChannels.MEMORY_SERVICE_SETTINGS, async (event, payload) =>
    withAuthenticatedValue(ctx, async (requestContext) => {
      if (deps.memoryServiceState.disposed) return fail(UNAVAILABLE);
      const envelope = MemoryServiceSettingsEnvelopeSchema.safeParse(payload);
      if (!envelope.success || !isOperation(envelope.data.operation)) {
        return fail({
          code: 'VALIDATION_ERROR',
          message: 'Invalid memory service operation',
          ...(envelope.success ? {} : { details: formatZodErrors(envelope.error.issues) }),
        });
      }
      const operation = envelope.data.operation;
      const profileId = deps.memory?.services?.profileId() ?? null;
      if (!port || !profileId) return fail(UNAVAILABLE);
      const parsedRequest = parseRequest(operation, envelope.data.request);
      if (!parsedRequest.success) {
        return fail({
          code: 'VALIDATION_ERROR',
          message: 'Invalid memory service operation',
          details: formatZodErrors(parsedRequest.error.issues),
        });
      }
      const sender = event?.sender;
      if (sender?.isDestroyed?.()) return fail(UNAVAILABLE);
      const abortController = new AbortController();
      const onDestroyed = () => abortController.abort();
      sender?.once?.('destroyed', onDestroyed);
      try {
        const method = port[operation] as unknown as (
          context: MemoryServiceSettingsCallContext,
          request: MemoryServiceSettingsRequest<MemoryServiceSettingsOperation>,
        ) => Promise<MemoryServiceSettingsResult<MemoryServiceSettingsOperation>>;
        let rawResult: MemoryServiceSettingsResult<MemoryServiceSettingsOperation>;
        try {
          rawResult = await method(
            {
              profileId,
              identityId: requestContext.identityId,
              signal: abortController.signal,
              requestKey: `${profileId}:${requestContext.identityId}:${++callCounter}`,
            },
            parsedRequest.data as MemoryServiceSettingsRequest<MemoryServiceSettingsOperation>,
          );
        } catch {
          return fail({ code: 'INTERNAL_ERROR', message: 'Memory service operation failed' });
        }
        // A Profile switch or module teardown wins: the old result must not
        // overwrite the next Profile's configuration.
        if (
          abortController.signal.aborted ||
          deps.memoryServiceState.disposed ||
          (deps.memory?.services?.profileId() ?? null) !== profileId
        ) {
          return fail(UNAVAILABLE);
        }
        const result = parseResult(operation, rawResult);
        if (!result) {
          return fail({ code: 'INTERNAL_ERROR', message: 'Memory service operation failed' });
        }
        return ok(result);
      } finally {
        sender?.removeListener?.('destroyed', onDestroyed);
      }
    }),
  );
  installed.push(AIChannels.MEMORY_SERVICE_SETTINGS);
}
