import { ipcMain } from 'electron';
import { AIChannels, type IElectronModuleContext } from '@memoflow/desktop-contracts';
import {
  AgentConversationSelectionSchema,
  agentMemoryKey,
  resolveAgentForConnection,
  MemoryRequestSchemas,
  MemoryResultSchemas,
  type MemoryOperation,
  type MemoryRequest,
  type MemoryResult,
} from '@memoflow/ai-contracts';
import { fail, ok } from '@memoflow/transport-contracts/result';
import { formatZodErrors } from '@memoflow/utils/result';
import { z } from 'zod';
import type {
  MemoryCallContext,
  MemoryServicePort,
} from '../../server/application/ports/memory.port';
import type { AITransportModuleInstance } from '../../server/infrastructure';
import { withAuthenticatedValue, type AIElectronHandlerDeps } from './context';
import type { AIElectronMemoryServiceSettingsOptions } from './memory-service';

export type AIElectronMemoryProfileId = string | (() => string | null | undefined);

/**
 * Host-owned M01 memory service injection for M11.
 *
 * `service` absent/null keeps the channels registered but fails every call
 * closed as unavailable, so legacy chat keeps working. `profileId` is resolved
 * on each call; a function lets the host report the active Profile.
 */
export interface AIElectronMemoryOptions {
  readonly service?: MemoryServicePort | null;
  readonly profileId: AIElectronMemoryProfileId;
  /**
   * External MCP memory service settings port (#1673, M19). Absent keeps the
   * settings channel registered but failing closed as unavailable, so the
   * existing memory surface keeps working.
   */
  readonly services?: AIElectronMemoryServiceSettingsOptions | null;
}

export interface MemoryRequestSession {
  readonly abortController: AbortController;
  readonly webContentsId: number;
  readonly identityId: string;
  readonly profileId: string;
}

export interface MemoryHandlerState {
  disposed: boolean;
  readonly requests: Map<string, MemoryRequestSession>;
}

export function createMemoryHandlerState(): MemoryHandlerState {
  return { disposed: false, requests: new Map() };
}

/** Invalidate pending calls before the next Profile's module registers. */
export function disposeMemoryHandlerState(state: MemoryHandlerState): void {
  state.disposed = true;
  for (const session of state.requests.values()) {
    session.abortController.abort();
  }
  state.requests.clear();
}

const MEMORY_OPERATIONS = [
  'discover',
  'select',
  'bind',
  'revoke',
  'preview',
  'prepare',
  'confirm',
  'cancel',
] as const satisfies readonly MemoryOperation[];

const MemoryOperationEnvelopeSchema = z.strictObject({
  requestId: z.string().min(1).max(200),
  operation: z.enum(MEMORY_OPERATIONS),
  request: z.unknown(),
});

const MemoryAbortEnvelopeSchema = z.strictObject({
  requestId: z.string().min(1).max(200),
});

type ScopeFailure = {
  readonly code: 'FORBIDDEN' | 'SERVICE_UNAVAILABLE';
  readonly message: string;
};

const UNAVAILABLE: ScopeFailure = { code: 'SERVICE_UNAVAILABLE', message: 'Memory unavailable' };
const FORBIDDEN: ScopeFailure = {
  code: 'FORBIDDEN',
  message: 'Memory scope is not permitted',
};

function resolveProfileId(memory: AIElectronMemoryOptions | undefined): string | null {
  if (!memory) return null;
  const value = typeof memory.profileId === 'function' ? memory.profileId() : memory.profileId;
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function parseOperationRequest<K extends MemoryOperation>(
  operation: K,
  raw: unknown,
):
  | { readonly success: true; readonly data: MemoryRequest<K> }
  | { readonly success: false; readonly error: z.ZodError } {
  const schema = MemoryRequestSchemas[operation] as unknown as z.ZodType<MemoryRequest<K>>;
  const parsed = schema.safeParse(raw);
  return parsed.success
    ? { success: true, data: parsed.data }
    : { success: false, error: parsed.error };
}

function parseOperationResult<K extends MemoryOperation>(
  operation: K,
  raw: unknown,
): MemoryResult<K> | null {
  const schema = MemoryResultSchemas[operation] as unknown as z.ZodType<MemoryResult<K>>;
  const parsed = schema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

async function callMemoryService<K extends MemoryOperation>(
  service: MemoryServicePort,
  operation: K,
  context: MemoryCallContext,
  request: MemoryRequest<K>,
): Promise<MemoryResult<K>> {
  const method = service[operation] as unknown as (
    context: MemoryCallContext,
    request: MemoryRequest<K>,
  ) => Promise<MemoryResult<K>>;
  return method(context, request);
}

async function verifyScope(
  instance: AITransportModuleInstance,
  identityId: string,
  request: MemoryRequest<MemoryOperation>,
): Promise<ScopeFailure | { agentKey: string }> {
  const registry = instance.agentRegistry;
  if (!registry) return UNAVAILABLE;
  let snapshot;
  try {
    snapshot = await registry.list(identityId);
  } catch {
    return UNAVAILABLE;
  }
  const agent = snapshot.instances.find(
    (candidate) => candidate.instanceId === request.agentInstanceId,
  );
  if (!agent || !agent.enabled) return FORBIDDEN;
  const scope = { agentKey: agentMemoryKey(agent) };
  if (!('conversationId' in request)) return scope;

  const runtime = instance.localAgentRuntime;
  if (!runtime) return UNAVAILABLE;
  let conversations;
  try {
    conversations = await runtime.listConversations(identityId);
  } catch {
    return UNAVAILABLE;
  }
  const conversation = conversations.find((item) => item.id === request.conversationId);
  if (
    !conversation ||
    resolveAgentForConnection(snapshot, conversation.connectionId)?.instanceId !== agent.instanceId
  )
    return FORBIDDEN;
  let selection;
  try {
    selection = await registry.execute(identityId, {
      action: 'conversation_selection',
      conversationId: request.conversationId,
    });
  } catch {
    return UNAVAILABLE;
  }
  if (selection === null) return scope;
  const parsedSelection = AgentConversationSelectionSchema.safeParse(selection);
  if (!parsedSelection.success) return UNAVAILABLE;
  return parsedSelection.data.agentInstanceId === request.agentInstanceId ? scope : FORBIDDEN;
}

/**
 * Scoped memory management channels.
 *
 * Authenticated identity, Profile, Agent instance and conversation ownership
 * are resolved by the host, never from request selectors. Service results are
 * validated against the strict public DTO before crossing IPC.
 */
export function registerMemoryHandlers(
  ctx: IElectronModuleContext,
  deps: AIElectronHandlerDeps,
): void {
  const { instance, installed, memory, memoryState } = deps;

  ipcMain.handle(AIChannels.MEMORY_OPERATION, async (event, payload) =>
    withAuthenticatedValue(ctx, async (requestContext) => {
      if (memoryState.disposed) return fail(UNAVAILABLE);
      const envelope = MemoryOperationEnvelopeSchema.safeParse(payload);
      if (!envelope.success) {
        return fail({
          code: 'VALIDATION_ERROR',
          message: 'Invalid memory operation',
          details: formatZodErrors(envelope.error.issues),
        });
      }
      const { requestId, operation } = envelope.data;
      const service = memory?.service;
      const profileId = resolveProfileId(memory);
      if (!service || !profileId) return fail(UNAVAILABLE);
      const parsedRequest = parseOperationRequest(operation, envelope.data.request);
      if (!parsedRequest.success) {
        return fail({
          code: 'VALIDATION_ERROR',
          message: 'Invalid memory operation',
          details: formatZodErrors(parsedRequest.error.issues),
        });
      }
      const sender = event?.sender;
      if (sender?.isDestroyed?.()) return fail(UNAVAILABLE);
      if (memoryState.requests.has(requestId)) {
        return fail({ code: 'CONFLICT', message: 'Memory request already active' });
      }

      const abortController = new AbortController();
      const session: MemoryRequestSession = {
        abortController,
        webContentsId: typeof sender?.id === 'number' ? sender.id : -1,
        identityId: requestContext.identityId,
        profileId,
      };
      memoryState.requests.set(requestId, session);
      const onDestroyed = () => abortController.abort();
      sender?.once?.('destroyed', onDestroyed);

      try {
        const scope = await verifyScope(instance, requestContext.identityId, parsedRequest.data);
        if (abortController.signal.aborted) {
          return ok({ status: 'cancelled' } as MemoryResult<MemoryOperation>);
        }
        if (memoryState.disposed) return fail(UNAVAILABLE);
        if ('code' in scope) return fail(scope);
        if (resolveProfileId(memory) !== profileId) return fail(UNAVAILABLE);

        const changedScope = async (): Promise<ScopeFailure | null> => {
          const latest = await verifyScope(instance, requestContext.identityId, parsedRequest.data);
          if (resolveProfileId(memory) !== profileId) return UNAVAILABLE;
          if ('code' in latest) return latest;
          return latest.agentKey === scope.agentKey ? null : FORBIDDEN;
        };
        const context: MemoryCallContext = {
          agentKey: scope.agentKey,
          ...(operation === 'confirm'
            ? { verifyWriteScope: async () => !(await changedScope()) }
            : {}),
          profileId,
          identityId: requestContext.identityId,
          agentInstanceId: parsedRequest.data.agentInstanceId,
          signal: abortController.signal,
        };
        let rawResult: MemoryResult<MemoryOperation>;
        try {
          rawResult = await callMemoryService(service, operation, context, parsedRequest.data);
        } catch {
          if (abortController.signal.aborted || memoryState.disposed) {
            return ok({ status: 'cancelled' } as MemoryResult<MemoryOperation>);
          }
          return fail({ code: 'INTERNAL_ERROR', message: 'Memory operation failed' });
        }

        const result = parseOperationResult(operation, rawResult);
        // Re-check ownership after asynchronous reads and draft preparation.
        // A completed write still needs its acknowledgement even after a switch.
        if (
          result?.status === 'ok' &&
          !abortController.signal.aborted &&
          (operation === 'preview' ||
            operation === 'prepare' ||
            operation === 'select' ||
            operation === 'discover')
        ) {
          const failure = await changedScope();
          if (failure && !abortController.signal.aborted) return fail(failure);
        }
        const profileChanged = resolveProfileId(memory) !== profileId;
        if (abortController.signal.aborted || profileChanged) {
          const status =
            result !== null && typeof result === 'object' && 'status' in result
              ? (result as { status?: unknown }).status
              : undefined;
          const writeOutcome =
            result !== null &&
            operation === 'confirm' &&
            (status === 'saved' || status === 'unknown');
          // A completed write must still be reported so the caller never
          // retries it; every other result is withheld from the old Profile.
          if (writeOutcome) return ok(result);
          if (abortController.signal.aborted) {
            return ok({ status: 'cancelled' } as MemoryResult<MemoryOperation>);
          }
          return fail(UNAVAILABLE);
        }
        if (!result) return fail({ code: 'INTERNAL_ERROR', message: 'Memory operation failed' });
        if (memoryState.disposed) return fail(UNAVAILABLE);
        return ok(result);
      } finally {
        sender?.removeListener?.('destroyed', onDestroyed);
        if (memoryState.requests.get(requestId) === session) {
          memoryState.requests.delete(requestId);
        }
      }
    }),
  );
  installed.push(AIChannels.MEMORY_OPERATION);

  ipcMain.handle(AIChannels.MEMORY_ABORT, async (event, payload) =>
    withAuthenticatedValue(ctx, async (requestContext) => {
      if (memoryState.disposed) return fail(UNAVAILABLE);
      const parsed = MemoryAbortEnvelopeSchema.safeParse(payload);
      if (!parsed.success) {
        return fail({ code: 'VALIDATION_ERROR', message: 'Invalid memory abort request' });
      }
      const session = memoryState.requests.get(parsed.data.requestId);
      if (!session) return ok({ accepted: false });
      const sender = event?.sender;
      const webContentsId = typeof sender?.id === 'number' ? sender.id : -1;
      if (
        session.identityId !== requestContext.identityId ||
        session.webContentsId !== webContentsId
      ) {
        return fail({ code: 'FORBIDDEN', message: 'Memory request is not owned by this window' });
      }
      session.abortController.abort();
      return ok({ accepted: true });
    }),
  );
  installed.push(AIChannels.MEMORY_ABORT);
}
