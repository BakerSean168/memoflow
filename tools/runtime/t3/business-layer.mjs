// Compiled inside the pinned McpHttpServer module. T3 owns discovery, authentication,
// tool routing, validation, elicitation and result encoding. Only the owner call crosses IPC.
import * as BusinessAccess from './threadAccess.ts';
import { assertNotLinked as assertLocalBusiness } from './linkOrigin.ts';
import { fromJsonSchemaDocument } from 'effect/SchemaRepresentation';
import { fromSchemaDraft2020_12 } from 'effect/JsonSchema';
import { randomUUID as businessRequestId } from 'node:crypto';

const businessCalls = new Map();
function businessRequest(message, signal, approve) {
  return new Promise((resolve, reject) => {
    const id = businessRequestId();
    function finish(result) {
      signal.removeEventListener('abort', cancel);
      businessCalls.delete(id);
      if (result.error) reject(new Error(result.error));
      else resolve(result.data);
    }
    function cancel() {
      finish({ error: 'CANCELLED' });
      if (process.connected) process.send({ kind: 'cancel', id });
    }
    signal.throwIfAborted();
    businessCalls.set(id, { finish, approve });
    signal.addEventListener('abort', cancel, { once: true });
    process.send({ ...message, id }, (error) => {
      if (error) finish({ error: 'UNAVAILABLE' });
    });
  });
}
if (process.send) {
  process.on('message', async (message) => {
    const pending = businessCalls.get(message.id);
    if (!pending) return;
    if (message.kind === 'result') pending.finish(message);
    if ((message.kind === 'ask' || message.kind === 'ask-plan') && pending.approve) {
      // A summary is rendered by the host as one aggregate prompt; the answer
      // is what the user decided, never a token the layer could replay.
      const answer = await pending
        .approve(message.operation, message.kind === 'ask-plan' ? message.summary : undefined)
        .catch(() => 'unavailable');
      if (process.connected && businessCalls.has(message.id))
        process.send({ kind: 'approval', id: message.id, answer });
    }
  });
  process.once('disconnect', () => {
    for (const call of businessCalls.values()) call.finish({ error: 'UNAVAILABLE' });
  });
}
// This hook runs after T3 authentication. Only discovery consults the snapshot. The
// Desktop owner checks current policy independently for every direct or deferred call.
// oxlint-disable-next-line no-unused-vars
function businessDiscovery(request, scope) {
  const method = request.headers['mcp-method'];
  if (
    request.method !== 'POST' ||
    (method && method !== 'tools/list' && request.headers['mcp-name'] !== 'tool_search')
  )
    return Effect.succeed(scope);
  return Effect.promise(async (signal) => ({
    ...scope,
    memoFlowVisibility: await businessVisibility(scope, signal),
  }));
}
async function businessVisibility(scope, signal) {
  if (!process.send || scope.client?.linked) return 'none';
  const client = scope.client;
  const visibility = await businessRequest(
    {
      kind: 'visibility',
      agentId: scope.thread?.providerInstanceId,
      client: client && { sessionId: client.sessionId, access: businessClientAccess(scope) },
    },
    AbortSignal.any([signal, AbortSignal.timeout(3000)]),
  ).catch(() => 'none');
  return visibility;
}
function businessClientAccess(scope) {
  const client = scope.client;
  const limits = McpInvocationContext.clientModeCeiling(client);
  return client.access === 'read-only' || limits.interactionMode !== 'default'
    ? 'read-only'
    : limits.runtimeMode;
}
function businessThreadMode(caller) {
  const mode = caller.limits.runtimeMode;
  const ceiling = caller.scope.runtimeModeCeiling;
  if (!ceiling) return mode;
  return McpInvocationContext.clientModeCeiling({ access: ceiling, narrowedTo: caller.limits })
    .runtimeMode;
}
// The diagnostic code always survives: collapsing it into a generic bucket is
// what hid denied, timed-out and missing-channel outcomes behind FORBIDDEN.
// This file is a string injected into the bundled T3 server by pack-server.mjs,
// so it cannot import the TypeScript contract across that process boundary.
// The set mirrors GatewayFailureCodeSchema (failure codes the T3 business
// bridge can actually return) and every code must also exist in
// packages/agent-gateway/src/contracts/index.ts. Change the taxonomy in both
// places together: tools/runtime/t3/business-failure-codes.test.mjs fails when
// the two drift apart.
const businessFailureCodes = new Set([
  'NOT_FOUND',
  'FORBIDDEN',
  'PERMISSION_DENIED',
  'APPROVAL_DECLINED',
  'APPROVAL_UNAVAILABLE',
  'CALL_INVALIDATED',
  'TIMEOUT',
  'INTERNAL_ERROR',
  'RATE_LIMITED',
  'UNAVAILABLE',
  'INVALID_CREDENTIAL',
  'CONFLICT',
  'IDEMPOTENCY_CONFLICT',
  'VALIDATION_ERROR',
  'OPERATION_IN_PROGRESS',
  'INSUFFICIENT_SCOPE',
]);
function businessFailure(error) {
  const message = error?.message;
  const code =
    typeof message === 'string' && businessFailureCodes.has(message)
      ? message === 'VALIDATION_ERROR'
        ? 'invalid_request'
        : message === 'CALL_INVALIDATED'
          ? 'parent_not_active'
          : [
                'INSUFFICIENT_SCOPE',
                'INVALID_CREDENTIAL',
                'PERMISSION_DENIED',
                'APPROVAL_DECLINED',
                'FORBIDDEN',
              ].includes(message)
            ? 'capability_denied'
            : 'orchestration_error'
      : message === 'CANCELLED'
        ? 'parent_not_active'
        : 'orchestration_error';
  // Preserve the concrete business outcome for the model and the log; the
  // code above keeps the upstream taxonomy while the message stays specific.
  return new OrchestratorMcpFailure({
    code,
    message: typeof message === 'string' && businessFailureCodes.has(message) ? message : code,
  });
}
// Bounded conversation projection for the ai_conversation_* tools. T3 owns the
// history inside this process, so the main process cannot query it; attach only
// the requested page to the invocation and let the main host authorize it.
const CONVERSATION_TEXT_LIMIT = 2000;
function conversationEpoch(value) {
  if (typeof value === 'number')
    return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
  if (value && typeof value === 'object') {
    const direct = value.epochMilliseconds ?? value.epochMillis ?? value.millis;
    if (typeof direct === 'number' && Number.isFinite(direct) && direct >= 0)
      return Math.trunc(direct);
  }
  const ms = Date.parse(String(value ?? ''));
  return Number.isFinite(ms) && ms >= 0 ? ms : 0;
}
function conversationPageNumber(value, fallback, max) {
  return Number.isInteger(value) ? Math.min(max, Math.max(1, value)) : fallback;
}
function conversationSummary(thread, messageCount) {
  return {
    id: String(thread.id),
    title: String(thread.title ?? '').slice(0, 500),
    status: thread.archivedAt == null ? 'Active' : 'Archived',
    messageCount,
    createdAt: conversationEpoch(thread.createdAt),
    updatedAt: conversationEpoch(thread.updatedAt),
  };
}
function conversationTranscript(records, page, pageSize) {
  const all = [...(records.messages ?? [])].sort(
    (a, b) => conversationEpoch(a.createdAt) - conversationEpoch(b.createdAt),
  );
  const messages = all.slice((page - 1) * pageSize, page * pageSize).map((message) => {
    const text = String(message.text ?? '');
    return {
      id: String(message.id),
      role: message.role,
      content: text.slice(0, CONVERSATION_TEXT_LIMIT),
      truncated: text.length > CONVERSATION_TEXT_LIMIT,
      attachments: (message.attachments ?? []).slice(0, 8).map((attachment) => ({
        filename: typeof attachment.name === 'string' ? attachment.name.slice(0, 255) : null,
        mediaType:
          typeof attachment.mimeType === 'string' && attachment.mimeType
            ? attachment.mimeType.slice(0, 200)
            : 'application/octet-stream',
        sizeBytes: Number.isInteger(attachment.sizeBytes) ? attachment.sizeBytes : null,
      })),
      createdAt: conversationEpoch(message.createdAt),
    };
  });
  return {
    messages,
    total: all.length,
    page,
    pageSize,
    hasMore: page * pageSize < all.length,
  };
}
function readConversationPayload(name, caller, input) {
  if (name === 'ai_conversation_list') {
    return Effect.gen(function* () {
      const shell = yield* caller.threads.getShellSnapshot({});
      const status =
        input?.status === 'Active' || input?.status === 'Archived' ? input.status : undefined;
      const page = conversationPageNumber(input?.page, 1, 10000);
      const pageSize = conversationPageNumber(input?.pageSize, 20, 50);
      const rows = [...(shell.threads ?? []), ...(shell.archivedThreads ?? [])]
        // Subagents, side chats and workflow steps live inside their parent's
        // view; they are not conversations of their own.
        .filter(
          (thread) =>
            !thread.lineage ||
            (thread.lineage.relationshipToParent !== 'subagent' &&
              thread.lineage.sideChat !== true &&
              thread.lineage.workflowStep !== true),
        )
        .filter((thread) => !status || (status === 'Archived') === (thread.archivedAt != null))
        .sort(
          (a, b) =>
            conversationEpoch(b.updatedAt) - conversationEpoch(a.updatedAt) ||
            (String(a.id) < String(b.id) ? 1 : String(a.id) > String(b.id) ? -1 : 0),
        );
      const slice = rows.slice((page - 1) * pageSize, page * pageSize);
      const conversations = yield* Effect.forEach(
        slice,
        (thread) =>
          caller.threads.getMessageCount(thread.id).pipe(
            Effect.map((count) => conversationSummary(thread, count)),
            Effect.catchAllCause(() => Effect.succeed(conversationSummary(thread, 0))),
          ),
        { concurrency: 4 },
      );
      return {
        kind: 'list',
        conversations,
        total: rows.length,
        page,
        pageSize,
      };
    });
  }
  return Effect.gen(function* () {
    const id = typeof input?.id === 'string' ? input.id.slice(0, 200) : '';
    const page = conversationPageNumber(input?.page, 1, 10000);
    const pageSize = conversationPageNumber(input?.pageSize, 10, 25);
    const records = yield* caller.threads
      .getThreadRecords(id, ['messages'])
      .pipe(Effect.catchAllCause(() => Effect.succeed(undefined)));
    if (!records?.thread)
      return {
        kind: 'transcript',
        conversationId: id,
        missing: true,
        messages: [],
        total: 0,
        page,
        pageSize,
        hasMore: false,
      };
    return {
      kind: 'transcript',
      conversationId: id,
      ...conversationTranscript(records, page, pageSize),
    };
  });
}
// Referenced by the layerTools insertion in pack-server.mjs.
// oxlint-disable-next-line no-unused-vars
const memoFlowLayer = !process.send
  ? Layer.empty
  : Layer.unwrap(
      Effect.gen(function* () {
        const definitions = yield* Effect.promise((signal) =>
          businessRequest({ kind: 'definitions' }, signal),
        );
        if (!definitions.length) return Layer.empty;
        const declarations = {};
        const tools = definitions.map(
          ({ name, description, inputSchema, readOnly, threadOnly }) => {
            const invoke = (input) =>
              Effect.gen(function* () {
                const caller = yield* BusinessAccess.readCaller();
                yield* BusinessAccess.assertLiveCaller(caller);
                yield* assertLocalBusiness(caller, 'access MemoFlow data');
                const thread = caller.scope.thread;
                const runId = caller.caller?.activeRunId;
                // T3 owns the conversation history and this projection only reads
                // caller.threads, so local runs and outside clients alike attach
                // it when asking about conversations.
                const conversation = name.startsWith('ai_conversation_')
                  ? yield* readConversationPayload(name, caller, input).pipe(
                      Effect.catchAllCause(() => Effect.succeed(undefined)),
                    )
                  : undefined;
                // An outside client of this environment's MCP server has no thread and no run.
                // It signs in with its own OAuth session, so the owner host enforces the write
                // scope and records the client as the caller instead of inventing a thread.
                if (!thread) {
                  const client = caller.scope.client;
                  if (!client)
                    return yield* new OrchestratorMcpFailure({
                      code: 'capability_denied',
                      message:
                        'An outside MemoFlow client or an active local MemoFlow run is required.',
                    });
                  return yield* Effect.tryPromise({
                    try: (signal) =>
                      businessRequest(
                        {
                          kind: 'invoke',
                          name,
                          input,
                          client: {
                            sessionId: client.sessionId,
                            label: client.label,
                            access: businessClientAccess(caller.scope),
                          },
                          conversation,
                        },
                        signal,
                      ),
                    catch: businessFailure,
                  });
                }
                if (!runId || (!readOnly && caller.limits.interactionMode !== 'default'))
                  return yield* new OrchestratorMcpFailure({
                    code: 'capability_denied',
                    message: 'An active local MemoFlow run is required.',
                  });
                const goalIntent =
                  name.startsWith('goal_') && !readOnly
                    ? (yield* caller.threads.getThreadRecords(thread.threadId, ['messages'], {
                        messageRunIds: [runId],
                        messageRoles: ['user'],
                      })).messages.at(-1)?.text
                    : undefined;
                const context = yield* Effect.context();
                const run = Effect.runPromiseWith(context);
                // Re-check the live caller after the user answered: a thread,
                // run, mode or vault switch during the prompt invalidates the
                // answer instead of approving a different session.
                const verifyCaller = async (signal) => {
                  try {
                    const current = await run(BusinessAccess.readCaller(), { signal });
                    await run(BusinessAccess.assertLiveCaller(current), { signal });
                    await run(assertLocalBusiness(current, 'access MemoFlow data'), { signal });
                    return current.scope.thread?.threadId === identity.threadId &&
                      current.scope.thread?.providerInstanceId === identity.agentId &&
                      current.caller?.activeRunId === runId &&
                      businessThreadMode(current) === identity.runtimeMode &&
                      (readOnly || current.limits.interactionMode === 'default')
                      ? 'allow'
                      : 'invalidated';
                  } catch {
                    return 'invalidated';
                  }
                };
                const identity = {
                  threadId: thread.threadId,
                  agentId: thread.providerInstanceId,
                  runtimeMode: businessThreadMode(caller),
                  runId,
                };
                return yield* Effect.tryPromise({
                  try: (signal) =>
                    businessRequest(
                      { kind: 'invoke', name, input, goalIntent, conversation, ...identity },
                      signal,
                      async (operation, summary) => {
                        // An aggregate plan summary is the prompt for the whole
                        // preview; a single-step ask names the operation only.
                        // Neither message dumps the raw input JSON.
                        const message = summary || 'MemoFlow · ' + operation;
                        const answer = await run(
                          McpClientInput.askApproval({
                            key: 'memoflow',
                            state: JSON.stringify([
                              identity,
                              operation,
                              summary ?? null,
                              readOnly ? null : input,
                            ]),
                            message,
                          }),
                          { signal },
                        );
                        if (answer === 'accepted') return verifyCaller(signal);
                        return answer === 'declined' ? 'deny' : 'unavailable';
                      },
                    ),
                  catch: businessFailure,
                });
              });
            // Business tools carry their own caller and permission checks, so an outside client
            // of this MCP server may call them; a workspace-bound tool still acts as its thread.
            const external = threadOnly !== true;
            declarations[name] = external
              ? readOnly
                ? McpToolAccess.reads(invoke)
                : McpToolAccess.writes(invoke)
              : readOnly
                ? McpToolAccess.readsAsCaller(invoke)
                : McpToolAccess.actsAsCaller(invoke);
            const tool = Tool.make(name, {
              description,
              parameters: fromJsonSchemaDocument(fromSchemaDraft2020_12(inputSchema), {
                patterns: 'apply',
                onExcessProperty: 'error',
              }),
              success: Schema.Record(Schema.String, Schema.Json),
              failure: OrchestratorMcpFailure,
              failureMode: 'return',
              dependencies: [
                McpInvocationContext.McpInvocationContext,
                ThreadManagementService.ThreadManagementService,
              ],
            }).annotate(Tool.Readonly, readOnly);
            if (!external)
              return tool.annotate(
                McpSchema.EnabledWhen,
                McpInvocationContext.hiddenFromOutsideClients,
              );
            return tool.annotate(McpSchema.EnabledWhen, () => {
              const fiber = Fiber.getCurrent();
              const scope =
                fiber &&
                Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
              const status = scope?.memoFlowVisibility;
              return status !== 'none' && (readOnly || status !== 'read');
            });
          },
        );
        const toolkit = Toolkit.make(...tools);
        return toolkitRegistration(toolkit, McpToolAccess.toLayer(toolkit, declarations));
      }),
    );
