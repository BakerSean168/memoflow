import {
  createWorkspaceTabReader,
  tabKey,
  tabOperations,
  type WorkspaceWindow,
} from './t3-workspace-tabs';
import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { GatewayFailureCodeSchema, GatewayReadError } from '@memoflow/agent-gateway';
import {
  registerReadTools,
  registerWriteTools,
  registerGoalPlanTools,
} from '@memoflow/agent-gateway/server';
import {
  executeAuthorized,
  resolveApplicationAccess,
  PermissionDeniedError,
  PermissionLocalRepository,
  type LocalToolContext,
} from '@memoflow/ai';
import { GoalIntentCommitBlockCodeSchema } from '@memoflow/ai-contracts';
import type { IKnowledgeSourcePort } from '@memoflow/ai/ports';
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type { UserTimeContextPort } from '@memoflow/time';
import type { DesktopLocalAgentToolsDomains } from '../modules/ai/local-agent-tools-domains';
import { registerKnowledgeTools } from '../modules/ai/local-agent-tools-knowledge-tools';
import { createLocalAgentOwnerReadPorts } from '../modules/ai/local-agent-tools-read-ports';
import { createLocalReadCall } from '../modules/ai/local-agent-tools-read-tools';
import { createLocalWriteCall } from '../modules/ai/local-agent-tools-write-call';
import { createLocalAgentWritePorts } from '../modules/ai/local-agent-tools-write-ports';
import { registerT3GoalTaskTools } from './t3-goal-task-tools';
import { registerT3ReadOverviews } from './t3-read-overviews';
import { registerT3DeleteTools, type DeleteGoalFn, type DeleteTaskPlanFn } from './t3-delete-tools';
import { createT3ConversationReadPort } from './t3-conversation-read';

type Dependencies = Pick<
  DesktopLocalAgentToolsDomains,
  | 'schedules'
  | 'knowledgeNoteWrites'
  | 'bindKnowledgeNote'
  | 'relations'
  | 'routineQuery'
  | 'notifications'
  | 'labels'
> & {
  db: IElectronDatabase;
  time: UserTimeContextPort;
  identityId: string;
  isActive(): boolean;
  knowledge?: IKnowledgeSourcePort;
  /** Owner seam for the high-risk whole-plan delete; absent means no delete tool. */
  taskPlanDelete?: DeleteTaskPlanFn;
  /** Owner seam for the high-risk archived-Goal delete; absent means no delete tool. */
  goalDelete?: DeleteGoalFn;
  /**
   * Whether outside MCP sessions may use business tools for this Profile. The
   * switch lives in the trusted settings channel (`externalBusinessAllowed`),
   * read on every call so turning it off blocks existing sessions immediately
   * while built-in T3 threads keep working.
   */
  externalBusinessAllowed?: () => Promise<boolean>;
};

// An unknown or missing host mode only permits reads. The host cannot grant business access.
const writeModes = new Set(['approval-required', 'auto', 'auto-accept-edits', 'full-access']);

type CallerIdentity = Pick<T3BusinessCaller, 'agentId' | 'client'>;
function applicationKey({ client, agentId }: CallerIdentity) {
  // T3 does not expose a stable OAuth client id. Never share grants across sessions by label.
  return client ? 't3-session:' + client.sessionId : 't3:' + agentId;
}

/** Supplied by the authenticated T3 host, never by tool arguments. */
export interface T3BusinessCaller {
  workspace?: WorkspaceWindow;
  /** A managed T3 thread. Absent for an outside MCP client of this Profile's T3 server. */
  threadId?: string;
  runId?: string;
  agentId?: string;
  /** Effective T3 thread mode after administrator limits. */
  runtimeMode?: string;
  /**
   * An outside MCP client that signed in to this Profile's T3 MCP server with OAuth.
   * It carries no thread, so the host attributes the call to the client session.
   */
  client?: {
    sessionId: string;
    label: string;
    /** The access the user approved: read-only or a runtime mode. */
    access: string;
  };
  signal: AbortSignal;
  requestId?: string;
  goalIntent?: string;
  /**
   * Bounded conversation projection attached by the T3 business bridge for one
   * `ai_conversation_*` invocation. Opaque here; validated by the read port.
   */
  conversations?: unknown;
  ask?(operationId: string): Promise<'allow' | 'deny' | 'timeout' | 'unavailable' | 'invalidated'>;
}

const readScopes = [
  'goals:read',
  'tasks:read',
  'schedules:read',
  'knowledge:read',
  'relations:read',
  'routines:read',
  'notifications:read',
  'labels:read',
  'ai:read',
];
const writeScopes = [
  'goals:write',
  'tasks:write',
  'schedules:write',
  'knowledge:write',
  'relations:write',
  'routines:write',
  'notifications:write',
];
const publicError = z.union([GatewayFailureCodeSchema, GoalIntentCommitBlockCodeSchema]);
type Tool = {
  description: string;
  inputSchema: z.ZodType;
  outputSchema: z.ZodType;
  readOnly: boolean;
  /** Acts as a live T3 thread, such as the workspace tabs, so outside clients never get it. */
  threadOnly?: boolean;
  call(input: unknown): Promise<{
    isError?: boolean;
    content: { text: string }[];
    structuredContent?: Record<string, unknown>;
  }>;
};

export function createT3BusinessTools(deps: Dependencies) {
  const {
    db,
    time,
    identityId,
    knowledge,
    schedules,
    knowledgeNoteWrites,
    bindKnowledgeNote,
    relations,
    routineQuery,
    notifications,
    labels,
    taskPlanDelete,
    goalDelete,
  } = deps;
  const domains = {
    schedules,
    knowledgeNoteWrites,
    bindKnowledgeNote,
    relations,
    routineQuery,
    notifications,
    labels,
  };
  const reads = createLocalAgentOwnerReadPorts(db, time, domains);
  const permissions = new PermissionLocalRepository(db);

  function externalBusinessAllowed() {
    return deps.externalBusinessAllowed?.() ?? Promise.resolve(true);
  }

  // Discovery only. Individual calls always evaluate the live policy and rules again.
  async function visibility(identity: CallerIdentity) {
    if (!deps.isActive() || !identityId || !(identity.client?.sessionId || identity.agentId))
      return 'none';
    if (identity.client && !(await externalBusinessAllowed())) return 'none';
    const settings = await permissions.getSettings(identityId);
    const { grant, accessMode, agentPreset } = resolveApplicationAccess(settings, {
      applicationId: applicationKey(identity),
      agentId: identity.client
        ? 'external-mcp:' + identity.client.sessionId
        : (identity.agentId ?? ''),
    });
    if (grant?.revoked) return 'none';
    if (
      settings?.preset === 'read_only' ||
      agentPreset === 'read_only' ||
      accessMode === 'read-only' ||
      (identity.client &&
        (!grant ||
          !writeModes.has(identity.client.access) ||
          identity.client.access === 'approval-required'))
    )
      return 'read';
    return 'write';
  }

  // Registration is synchronous. Each invocation binds a fresh request context so parallel
  // threads can never share an approval, deadline or caller identity. Discovery cannot execute.
  function bind(caller?: T3BusinessCaller) {
    const tools = new Map<string, Tool>();
    const requestId = caller?.requestId ?? randomUUID();
    const startedAt = Date.now();
    const signal = caller
      ? AbortSignal.any([caller.signal, AbortSignal.timeout(120_000)])
      : AbortSignal.abort();
    const threadId = caller?.threadId;
    const runId = caller?.runId;
    const agentId = caller?.agentId;
    const external = caller?.client;
    const mode = external ? external.access : caller?.runtimeMode;
    const canWrite = writeModes.has(mode ?? '');
    const ask = external ? undefined : caller?.ask;
    // An outside client has no thread or run; the consent it signed in with is its
    // credential, so it is attributed by session instead of borrowing a thread.
    const connectionId = external ? 'external-mcp:' + external.sessionId : (agentId ?? '');
    const conversationId = threadId ?? (external ? 'external:' + external.sessionId : '');
    const runKey = runId ?? (external ? requestId : '');
    function check() {
      if (signal.aborted && signal.reason?.name === 'TimeoutError')
        throw new GatewayReadError('TIMEOUT');
      if (!caller || signal.aborted || !deps.isActive())
        throw new GatewayReadError('CALL_INVALIDATED');
      if (!identityId) throw new GatewayReadError('INVALID_CREDENTIAL');
      if (!external && threadId && runId && agentId) return;
      if (external?.sessionId && !threadId && !runId && !agentId) return;
      throw new GatewayReadError('INVALID_CREDENTIAL');
    }
    const context: LocalToolContext = {
      identityId,
      connectionId,
      conversationId,
      runId: runKey,
      agentRunId: runId,
      threadId,
      goalIntent: caller?.goalIntent,
      source: 'ipc',
      requestId,
      traceId: requestId,
      startedAt,
      deadlineAt: startedAt + 120_000,
      signal,
      writeScopes,
      async authorize(scope) {
        check();
        if (!readScopes.includes(scope) && !(canWrite && writeScopes.includes(scope)))
          throw new GatewayReadError('INSUFFICIENT_SCOPE');
      },
      async track(work) {
        check();
        const result = await work();
        check();
        return result;
      },
      async executeAuthorized(operationId, _tool, work) {
        check();
        let interrupted: 'unavailable' | 'invalidated' | undefined;
        try {
          return await executeAuthorized(
            permissions,
            {
              owner: identityId,
              requestId,
              runId: runKey,
              agentId: connectionId,
              applicationId: applicationKey({ client: external, agentId }),
              conversationId,
              operationId,
              requireApplicationGrant: !!external,
              hostApproval:
                mode === 'approval-required'
                  ? 'write'
                  : mode === 'auto-accept-edits'
                    ? 'sensitive'
                    : undefined,
              ask: !ask
                ? undefined
                : async () => {
                    check();
                    const response = await ask(operationId);
                    if (response === 'unavailable' || response === 'invalidated')
                      interrupted = response;
                    return response;
                  },
            },
            async () => {
              check();
              return work();
            },
          );
        } catch (error) {
          if (error instanceof PermissionDeniedError) {
            if (interrupted === 'invalidated') throw new GatewayReadError('CALL_INVALIDATED');
            if (interrupted === 'unavailable' || error.decision === 'ask')
              throw new GatewayReadError('APPROVAL_UNAVAILABLE');
            if (error.decidedBy === 'timeout') throw new GatewayReadError('TIMEOUT');
            if (error.decidedBy === 'user') throw new GatewayReadError('APPROVAL_DECLINED');
            throw new GatewayReadError('PERMISSION_DENIED');
          }
          throw error;
        }
      },
    };
    // The existing registration functions use only registerTool. Collect the owner schemas
    // and callbacks here without creating an MCP server, transport or persistent client.
    const registrations = {
      registerTool(
        name: string,
        definition: {
          description: string;
          inputSchema: z.ZodType | z.ZodRawShape;
          outputSchema: z.ZodType | z.ZodRawShape;
          annotations?: { readOnlyHint?: boolean };
        },
        call: Tool['call'],
      ) {
        const schema = definition.inputSchema;
        const output = definition.outputSchema;
        tools.set(name, {
          outputSchema: output instanceof z.ZodType ? output : z.strictObject(output),
          description: definition.description,
          inputSchema: schema instanceof z.ZodType ? schema : z.strictObject(schema),
          readOnly: definition.annotations?.readOnlyHint === true,
          call,
        });
      },
    } as unknown as McpServer;
    registerReadTools(
      registrations,
      {
        cursorSecret: reads.cursorSecret,
        goals: reads.goal,
        tasks: reads.task,
        schedules: reads.schedule,
        relations: reads.relation,
        // Routine reads run against the host-selected live Routine query
        // projection, so an absent port removes the Routine tools instead of
        // answering from a second, divergent owner.
        routines: routineQuery ? reads.routine : undefined,
        notifications: reads.notification,
        labels,
        // T3 owns conversation history, so the bridge hands one bounded
        // projection to the invocation that asked for it. The port stays bound
        // during discovery; only a call without data fails.
        assistantConversation: createT3ConversationReadPort(() => caller?.conversations),
      },
      context,
      { deadlineAt: context.deadlineAt, signal },
      createLocalReadCall(context),
    );
    registerT3ReadOverviews(registrations, context, reads, db, time);
    registerT3GoalTaskTools(registrations, context, reads, time);
    const { writes, writeAuthority } = createLocalAgentWritePorts({
      db,
      time,
      domains,
      reads,
      context,
    });
    const writeCall = createLocalWriteCall(context);
    registerWriteTools(registrations, writes, context, writeAuthority, writeCall);
    // Whole-plan apply reuses the very same owner write ports and per-step
    // authorization as the primitive tools; only the composition is shared.
    registerGoalPlanTools(registrations, {
      writes,
      context,
      authority: writeAuthority,
      call: writeCall,
      signal,
      deadlineAt: context.deadlineAt,
    });
    registerKnowledgeTools({
      server: registrations,
      context,
      knowledge,
      bindKnowledgeNote,
      knowledgeNoteWrites,
      writeCall,
    });
    registerT3DeleteTools({
      server: registrations,
      context,
      writeCall,
      deleteTaskPlan: taskPlanDelete,
      deleteGoal: goalDelete,
    });
    for (const name of tabOperations) {
      const active = name === 'workspace_get_active_tab';
      const operation = active ? 'workspace.active_tab' : 'workspace.list_tabs';
      tools.set(name, {
        description: active
          ? 'Ask to read the current visible Goal or Task tab, not the message references.'
          : 'Ask to list open Goal and Task tabs only when the user requests them. Never use to restore removed references.',
        readOnly: true,
        threadOnly: true,
        inputSchema: z.strictObject({}),
        outputSchema: z.strictObject({
          tabs: z
            .array(tabKey.extend({ name: z.string().min(1).max(160), source: z.literal('tab') }))
            .max(active ? 1 : 30),
        }),
        async call() {
          const window = caller?.workspace;
          if (!caller || !threadId || !window || !window.isLive(threadId))
            throw new GatewayReadError('FORBIDDEN');
          const read = createWorkspaceTabReader({
            isLive: (c) => !signal.aborted && deps.isActive() && window.isLive(c.threadId ?? ''),
            // The reader awaits this gate before enumerating, so consent is enforced inside the
            // adapter rather than left to each caller to remember.
            authorize: (_c, _op, work) => context.executeAuthorized(operation, name, work),
            snapshot: (_, op) => window.snapshot(op),
            readOwnedTitle: async (_, key) =>
              context.executeAuthorized(key.kind + '.read', name, async () => {
                const budget = { signal, deadlineAt: context.deadlineAt };
                const row =
                  key.kind === 'goal'
                    ? await reads.goal.getGoal(key.id, context, budget)
                    : await reads.task.getTaskPlan(key.id, context, budget);
                return row?.id === key.id ? row.name : null;
              }),
          });
          const tabs = await read(name, caller);
          return { content: [], structuredContent: { tabs } };
        },
      });
    }
    return { tools, check, canWrite };
  }

  /**
   * Read-only inventory of the tools this Profile's business layer would publish,
   * used by the Apps & Permissions settings read model to describe an external
   * session's effective reach. Never executes a tool and never exposes inputs.
   */
  function inventory() {
    const { tools } = bind();
    return Array.from(tools, ([name, tool]) => ({
      name,
      description: tool.description,
      readOnly: tool.readOnly,
      threadOnly: tool.threadOnly === true,
    }));
  }

  const definitions = Array.from(bind().tools, ([name, tool]) => ({
    name,
    // The hosted description points agents to a planning workflow outside this toolkit.
    description:
      name === 'goal_create'
        ? 'Create an owned Goal with initial Key Results. Retry using the same idempotencyKey.'
        : tool.description,
    inputSchema: z.toJSONSchema(tool.inputSchema, {
      io: 'input',
      unrepresentable: 'any',
    }),
    readOnly: tool.readOnly,
    ...(tool.threadOnly ? { threadOnly: true } : {}),
  }));
  async function invoke(name: string, input: unknown, caller: T3BusinessCaller) {
    const { tools, check, canWrite } = bind(caller);
    check();
    const tool = tools.get(name);
    if (!tool) throw new GatewayReadError('FORBIDDEN');
    if (caller.client && tool.threadOnly) throw new GatewayReadError('FORBIDDEN');
    if (caller.client && !(await externalBusinessAllowed()))
      throw new GatewayReadError('FORBIDDEN');
    if (!canWrite && !tool.readOnly) throw new GatewayReadError('INSUFFICIENT_SCOPE');
    const parsed = tool.inputSchema.safeParse(input);
    if (!parsed.success) throw new GatewayReadError('VALIDATION_ERROR');
    const result = await Promise.resolve(tool.call(parsed.data)).catch((error) => {
      if (error instanceof GatewayReadError) throw error;
      throw new GatewayReadError('INTERNAL_ERROR');
    });
    check();
    if (result.isError || !result.structuredContent) {
      const code = publicError.safeParse(result.content[0]?.text);
      throw new Error(code.success ? code.data : 'INTERNAL_ERROR');
    }
    const output = tool.outputSchema.safeParse(result.structuredContent);
    if (!output.success) throw new GatewayReadError('INTERNAL_ERROR');
    return output.data as Record<string, unknown>;
  }
  return { definitions, visibility, invoke, inventory };
}

export type T3BusinessTools = ReturnType<typeof createT3BusinessTools>;
