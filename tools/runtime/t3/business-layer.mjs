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
    if (message.kind === 'ask' && pending.approve) {
      const allowed = await pending.approve(message.operation).catch(() => false);
      if (process.connected && businessCalls.has(message.id))
        process.send({ kind: 'approval', id: message.id, allowed });
    }
  });
  process.once('disconnect', () => {
    for (const call of businessCalls.values()) call.finish({ error: 'UNAVAILABLE' });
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
        const tools = definitions.map(({ name, description, inputSchema, readOnly }) => {
          const invoke = (input) =>
            Effect.gen(function* () {
              const caller = yield* BusinessAccess.readCaller();
              yield* BusinessAccess.assertLiveCaller(caller);
              yield* assertLocalBusiness(caller, 'access MemoFlow data');
              const thread = caller.scope.thread;
              const runId = caller.caller?.activeRunId;
              if (!thread || !runId || (!readOnly && caller.limits.interactionMode !== 'default'))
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
              const identity = {
                threadId: thread.threadId,
                agentId: thread.providerInstanceId,
                runId,
              };
              return yield* Effect.tryPromise({
                try: (signal) =>
                  businessRequest(
                    { kind: 'invoke', name, input, goalIntent, ...identity },
                    signal,
                    async (operation) => {
                      const answer = await run(
                        McpClientInput.askApproval({
                          key: 'memoflow',
                          state: JSON.stringify([identity, operation, name, input]),
                          message: ['MemoFlow · ' + operation, JSON.stringify(input)].join('\n'),
                        }),
                        { signal },
                      );
                      if (answer !== 'accepted') return false;
                      const current = await run(BusinessAccess.readCaller(), { signal });
                      await run(BusinessAccess.assertLiveCaller(current), { signal });
                      await run(assertLocalBusiness(current, 'access MemoFlow data'), { signal });
                      return (
                        current.scope.thread?.threadId === identity.threadId &&
                        current.scope.thread?.providerInstanceId === identity.agentId &&
                        current.caller?.activeRunId === runId &&
                        current.limits.interactionMode === 'default'
                      );
                    },
                  ),
                catch: (error) =>
                  new OrchestratorMcpFailure({ code: 'invalid_request', message: error.message }),
              });
            });
          declarations[name] = readOnly
            ? McpToolAccess.readsAsCaller(invoke)
            : McpToolAccess.actsAsCaller(invoke);
          return Tool.make(name, {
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
          })
            .annotate(Tool.Readonly, readOnly)
            .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
        });
        const toolkit = Toolkit.make(...tools);
        return toolkitRegistration(toolkit, McpToolAccess.toLayer(toolkit, declarations));
      }),
    );
