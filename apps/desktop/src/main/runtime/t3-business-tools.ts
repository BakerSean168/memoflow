import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { GatewayFailureCodeSchema, GatewayReadError } from '@memoflow/agent-gateway';
import { registerReadTools, registerWriteTools } from '@memoflow/agent-gateway/server';
import {
  executeAuthorized,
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
import { registerT3ReadOverviews } from './t3-read-overviews';

type Dependencies = Pick<
  DesktopLocalAgentToolsDomains,
  'schedules' | 'knowledgeNoteWrites' | 'bindKnowledgeNote'
> & {
  db: IElectronDatabase;
  time: UserTimeContextPort;
  identityId: string;
  isActive(): boolean;
  knowledge?: IKnowledgeSourcePort;
};

/** Supplied by the authenticated T3 host, never by tool arguments. */
export interface T3BusinessCaller {
  threadId: string;
  runId: string;
  agentId: string;
  signal: AbortSignal;
  requestId?: string;
  goalIntent?: string;
  ask?(operationId: string): Promise<'allow' | 'deny' | 'timeout'>;
}

const readScopes = ['goals:read', 'tasks:read', 'schedules:read', 'knowledge:read'];
const writeScopes = ['goals:write', 'tasks:write', 'schedules:write', 'knowledge:write'];
const publicError = z.union([GatewayFailureCodeSchema, GoalIntentCommitBlockCodeSchema]);
type Tool = {
  description: string;
  inputSchema: z.ZodType;
  outputSchema: z.ZodType;
  readOnly: boolean;
  call(input: unknown): Promise<{
    isError?: boolean;
    content: { text: string }[];
    structuredContent?: Record<string, unknown>;
  }>;
};

export function createT3BusinessTools(deps: Dependencies) {
  const { db, time, identityId, knowledge, schedules, knowledgeNoteWrites, bindKnowledgeNote } =
    deps;
  const domains = { schedules, knowledgeNoteWrites, bindKnowledgeNote };
  const reads = createLocalAgentOwnerReadPorts(db, time, domains);
  const permissions = new PermissionLocalRepository(db);

  // Registration is synchronous. Each invocation binds a fresh request context so parallel
  // threads can never share an approval, deadline or caller identity. Discovery cannot execute.
  function bind(caller?: T3BusinessCaller) {
    const tools = new Map<string, Tool>();
    const requestId = caller?.requestId ?? randomUUID();
    const startedAt = Date.now();
    const signal = caller
      ? AbortSignal.any([caller.signal, AbortSignal.timeout(120_000)])
      : AbortSignal.abort();
    function check() {
      if (
        !caller ||
        signal.aborted ||
        !deps.isActive() ||
        !identityId ||
        !caller.agentId ||
        !caller.runId ||
        !caller.threadId
      )
        throw new GatewayReadError('FORBIDDEN');
    }
    const context: LocalToolContext = {
      identityId,
      connectionId: caller?.agentId ?? '',
      conversationId: caller?.threadId ?? '',
      runId: caller?.runId ?? '',
      agentRunId: caller?.runId,
      threadId: caller?.threadId,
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
        if (!readScopes.includes(scope) && !writeScopes.includes(scope))
          throw new GatewayReadError('FORBIDDEN');
      },
      async track(work) {
        check();
        const result = await work();
        check();
        return result;
      },
      async executeAuthorized(operationId, _tool, work) {
        check();
        try {
          return await executeAuthorized(
            permissions,
            {
              owner: identityId,
              requestId,
              runId: context.runId,
              agentId: context.connectionId,
              conversationId: context.conversationId,
              operationId,
              ask: async () => {
                check();
                return caller?.ask?.(operationId) ?? 'deny';
              },
            },
            async () => {
              check();
              return work();
            },
          );
        } catch (error) {
          if (error instanceof PermissionDeniedError)
            throw new GatewayReadError('PERMISSION_DENIED');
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
      },
      context,
      { deadlineAt: context.deadlineAt, signal },
      readScopes,
      createLocalReadCall(context),
    );
    registerT3ReadOverviews(registrations, context, reads, db, time);
    const { writes, writeAuthority } = createLocalAgentWritePorts({
      db,
      time,
      domains,
      reads,
      context,
    });
    const writeCall = createLocalWriteCall(context);
    registerWriteTools(registrations, writes, context, writeScopes, writeAuthority, writeCall);
    registerKnowledgeTools({
      server: registrations,
      context,
      knowledge,
      bindKnowledgeNote,
      knowledgeNoteWrites,
      writeCall,
    });
    return { tools, check };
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
  }));
  async function invoke(name: string, input: unknown, caller: T3BusinessCaller) {
    const { tools, check } = bind(caller);
    check();
    const tool = tools.get(name);
    if (!tool) throw new GatewayReadError('FORBIDDEN');
    const parsed = tool.inputSchema.safeParse(input);
    if (!parsed.success) throw new GatewayReadError('VALIDATION_ERROR');
    const result = await tool.call(parsed.data).catch(() => {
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
  return { definitions, invoke };
}

export type T3BusinessTools = ReturnType<typeof createT3BusinessTools>;
