/**
 * Knowledge tool surface for the Desktop local-agent host: read-only Vault
 * search/read, Goal note binding, and direct native note writes.
 *
 * These tools are registered only when the host supplied the corresponding
 * domain seam and the caller's grant carries the required write scope, so an
 * absent port removes the tool instead of degrading authorization.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { GatewayFailureCodeSchema, GatewayReadError } from '@memoflow/agent-gateway';
import type { ReadToolCall } from '@memoflow/agent-gateway/server';
import {
  permissionOperationForTool,
  type IKnowledgeNoteWritePort,
  type LocalToolContext,
} from '@memoflow/ai';
import type { IKnowledgeSourcePort, KnowledgeSourceSummary } from '@memoflow/ai/ports';
import { KnowledgeContextSourceSchema } from '@memoflow/ai-contracts';
import {
  KnowledgeNoteBindingCandidateSchema,
  KnowledgeDocumentIdSchema,
  KnowledgeDocumentIdWireSchema,
} from '@memoflow/repository-contracts';
import {
  BindGoalKnowledgeNoteReqSchema,
  BindGoalKnowledgeNoteResSchema,
} from '@memoflow/relation-contracts';
import type { BindGoalKnowledgeNoteService } from '../relation/bind-goal-knowledge-note';
import { markdownRange, readMarkdownRange } from './knowledge-markdown-range';

export interface KnowledgeToolOptions {
  readonly server: McpServer;
  readonly context: LocalToolContext;
  readonly knowledge?: IKnowledgeSourcePort;
  readonly bindKnowledgeNote?: Pick<BindGoalKnowledgeNoteService, 'bind' | 'ensureIdentity'>;
  readonly knowledgeNoteWrites?: IKnowledgeNoteWritePort;
  readonly writeCall: ReadToolCall;
}

export function registerKnowledgeTools(options: KnowledgeToolOptions): void {
  const { server, context, knowledge, writeCall } = options;
  if (knowledge) registerKnowledgeReadTools(server, context, knowledge);
  registerKnowledgeNoteBindTool(server, context, options.bindKnowledgeNote, writeCall);
  registerKnowledgeNoteWriteTools(server, context, options.knowledgeNoteWrites);
}

function registerKnowledgeReadTools(
  server: McpServer,
  context: LocalToolContext,
  knowledge: IKnowledgeSourcePort,
): void {
  const reference = z.object({
    documentId: KnowledgeDocumentIdWireSchema.nullable(),
    referenceTool: z.literal('knowledge_note_bind'),
    source: KnowledgeContextSourceSchema,
    url: z.string().max(16 * 1024),
    spaceId: z.string(),
    path: z.string(),
    title: z.string(),
    excerpt: z.string(),
    matchLines: z.array(z.number().int().positive()).max(5),
    candidate: KnowledgeNoteBindingCandidateSchema.extend({
      documentId: KnowledgeDocumentIdWireSchema.optional(),
    }),
    contentHash: z.string(),
  });
  function clip(text: string, limit: number) {
    return text.slice(0, limit).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, '');
  }
  function project(note: KnowledgeSourceSummary) {
    if (note.identityId !== context.identityId) throw new GatewayReadError('FORBIDDEN');
    return reference.parse({
      documentId: note.knowledgeDocumentId,
      referenceTool: 'knowledge_note_bind',
      url: note.knowledgeDocumentId
        ? `/repository?note=${note.knowledgeDocumentId}`
        : `/repository?notePath=${encodeURIComponent(note.sourcePath)}&sourceBindingId=${encodeURIComponent(note.repositoryId)}`,
      source: {
        kind: 'local_vault',
        bindingId: note.repositoryId,
        relativePath: note.sourcePath,
        contentHash: note.sourceContentHash,
      },
      spaceId: note.knowledgeSpaceId,
      path: note.sourcePath,
      title: clip(note.title ?? note.sourcePath, 256),
      excerpt: clip(note.matches?.[0]?.lineContent ?? note.excerpt, 500),
      matchLines: note.matches?.map((match) => match.lineNumber) ?? [],
      candidate: {
        bindingId: note.repositoryId,
        relativePath: note.sourcePath,
        contentHash: note.sourceContentHash,
        ...(note.knowledgeDocumentId ? { documentId: note.knowledgeDocumentId } : {}),
      },
      contentHash: note.sourceContentHash,
    });
  }
  async function read(toolName: string, work: () => Promise<Record<string, unknown>>) {
    try {
      const operationId = permissionOperationForTool(toolName)?.id ?? toolName;
      const result = await context.executeAuthorized(operationId, toolName, async () => {
        await context.authorize('knowledge:read');
        const value = await context.track(work);
        await context.authorize('knowledge:read');
        if (Buffer.byteLength(JSON.stringify(value)) > 120 * 1024)
          throw new GatewayReadError('RESPONSE_TOO_LARGE');
        return value;
      });
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result) }],
        structuredContent: result,
      };
    } catch (error) {
      const rawCode = error instanceof Error && 'code' in error ? error.code : undefined;
      const parsedCode = GatewayFailureCodeSchema.safeParse(rawCode);
      const code =
        rawCode === 'LOCAL_AGENT_PERMISSION_DENIED'
          ? 'PERMISSION_DENIED'
          : parsedCode.success
            ? parsedCode.data
            : 'UNAVAILABLE';
      // A reference that can no longer be verified must tell the caller WHY it
      // was rejected (Switched Vault / changed version / duplicate identity) and
      // with which concrete binding, path or version. Other failures keep the
      // existing code-only form so the permission denial shape is unchanged.
      const message = error instanceof Error ? error.message : '';
      if ((code === 'CONFLICT' || code === 'NOT_FOUND') && message && message !== code) {
        const detailed = new GatewayReadError(code);
        detailed.message = `${code}: ${message}`;
        throw detailed;
      }
      return {
        isError: true,
        content: [{ type: 'text' as const, text: code }],
        structuredContent: { error: { code } },
      };
    }
  }
  const annotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  server.registerTool(
    'knowledge_search',
    {
      description:
        'Search Markdown notes in the current local Vault. Returns the first matching line excerpt and up to five 1-based matchLines (empty for path/title only). Use source for range reads and candidate for authorized whole-note binding.',
      inputSchema: z
        .object({
          query: z.string().trim().min(1).max(500),
          limit: z.number().int().min(1).max(20).default(10),
        })
        .strict(),
      outputSchema: z.object({ items: z.array(reference).max(20) }),
      annotations,
    },
    (input) =>
      read('knowledge_search', async () => ({
        items: (await knowledge.listRelevantNotes(context.identityId, input.query, input.limit))
          .slice(0, input.limit)
          .map(project),
      })),
  );
  server.registerTool(
    'knowledge_get',
    {
      description:
        'Read a local Vault note using the exact source reference or stable documentId returned by knowledge_search. Supply exactly one. For large notes use source and range (1-based inclusive lines). Pass nextRange back with the same source until null. startOffset counts UTF-16 units within the line. Re-search stale sources. Never replace a note with partial content.',
      inputSchema: z
        .object({
          documentId: KnowledgeDocumentIdWireSchema.optional(),
          source: KnowledgeContextSourceSchema.optional(),
          range: markdownRange.optional(),
          spaceId: z.string().min(1).max(512).optional(),
        })
        .strict(),
      outputSchema: z.object({
        note: reference
          .extend({
            content: z.string(),
            partial: z.boolean(),
            range: markdownRange.nullable(),
            nextRange: markdownRange.nullable(),
          })
          .nullable(),
      }),
      annotations,
    },
    (input) =>
      read('knowledge_get', async () => {
        if (Boolean(input.documentId) === Boolean(input.source) || (input.range && !input.source))
          throw new GatewayReadError('VALIDATION_ERROR');
        const note = input.source
          ? await knowledge.getNoteBySource(context.identityId, input.source)
          : await knowledge.getNoteById(
              context.identityId,
              KnowledgeDocumentIdSchema.parse(input.documentId),
              input.spaceId,
            );
        if (!note || (input.spaceId && input.spaceId !== note.knowledgeSpaceId))
          return { note: null };
        if (input.range) {
          const page = readMarkdownRange(note.content, input.range);
          return {
            note: {
              ...project(note),
              ...page,
              excerpt: clip(page.content, 500),
            },
          };
        }
        if (Buffer.byteLength(note.content) > 100 * 1024)
          throw new GatewayReadError('RESPONSE_TOO_LARGE');
        return {
          note: {
            ...project(note),
            content: note.content,
            partial: false,
            range: null,
            nextRange: null,
          },
        };
      }),
  );
  // Only a host that can resolve the binding registers this tool: the agent
  // needs the real directory to read Markdown with its own file tools, while
  // every write still goes through the note owner tools above.
  if (!knowledge.describeVault) return;
  const describeVault = knowledge.describeVault.bind(knowledge);
  const vaultLocation = z.object({
    bindingId: z.string().min(1).max(256),
    knowledgeSpaceId: z.string().min(1).max(256),
    displayName: z.string().min(1).max(256),
    rootPath: z.string().min(1).max(4096),
    health: z.enum(['Available', 'Missing', 'Unreadable']),
    observedAt: z.number(),
  });
  server.registerTool(
    'knowledge_vault_locate',
    {
      description:
        'Return the absolute root path of the local Vault this Profile is bound to, with its observed health. Use that path with your own file tools to search and read Markdown directly, citing Vault-relative paths and line numbers. The path locates files only: create or edit notes exclusively through knowledge_note_create and knowledge_note_update, and never write through file or shell tools.',
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({ vault: vaultLocation.nullable() }),
      annotations,
    },
    () =>
      read('knowledge_vault_locate', async () => {
        const location = await describeVault(context.identityId);
        return { vault: location ? vaultLocation.parse(location) : null };
      }),
  );
}

function registerKnowledgeNoteBindTool(
  server: McpServer,
  context: LocalToolContext,
  bindKnowledgeNote: Pick<BindGoalKnowledgeNoteService, 'bind' | 'ensureIdentity'> | undefined,
  writeCall: ReadToolCall,
): void {
  if (
    !bindKnowledgeNote ||
    !context.writeScopes.includes('knowledge:write') ||
    !context.writeScopes.includes('goals:write')
  )
    return;
  const binder = bindKnowledgeNote;
  server.registerTool(
    'knowledge_note_bind',
    {
      description:
        'Reference an existing whole Vault note and bind it to a Goal. Writes only a stable frontmatter identity marker; preserves the body. Retry the same requestId and candidate idempotently; partial results require retry.',
      inputSchema: BindGoalKnowledgeNoteReqSchema.shape,
      outputSchema: BindGoalKnowledgeNoteResSchema,
    },
    (input) =>
      writeCall('knowledge_note_bind', 'knowledge:write', async () => {
        await context.authorize('goals:write');
        return binder.bind(context.identityId, BindGoalKnowledgeNoteReqSchema.parse(input));
      }),
  );
}

function registerKnowledgeNoteWriteTools(
  server: McpServer,
  context: LocalToolContext,
  knowledgeNoteWrites: IKnowledgeNoteWritePort | undefined,
): void {
  // Direct Vault writes for every authorized caller, external MCP included:
  // there is no draft/deliver staging step.
  if (!knowledgeNoteWrites || !context.writeScopes.includes('knowledge:write')) return;
  const noteResult = z.object({
    created: z.boolean(),
    note: z.object({
      bindingId: z.string(),
      documentId: z.string(),
      relativePath: z.string(),
      contentHash: z.string(),
    }),
  });
  const writeNote = async (
    toolName: 'knowledge_note_create' | 'knowledge_note_update',
    operationId: string,
    input:
      | { operation: 'create'; relativePath: string; contentMarkdown: string }
      | {
          operation: 'update';
          source: {
            kind: 'local_vault' | 'github_projection';
            bindingId: string;
            relativePath: string;
            contentHash: string;
          };
          documentId: string | null;
          contentMarkdown: string;
        },
  ) => {
    try {
      const value = await context.executeAuthorized(operationId, toolName, async () => {
        await context.authorize('knowledge:write');
        const contentHash = createHash('sha256').update(input.contentMarkdown).digest('hex');
        // The tool call request id is stable across transport retries, so
        // an identical retry replays the durable write instead of
        // appending a second note.
        const requestId =
          input.operation === 'create'
            ? `local-tool:${context.requestId}:${toolName}:${input.relativePath}:${contentHash}`
            : `local-tool:${context.requestId}:${toolName}:${input.source.bindingId}:${input.source.relativePath}:${input.source.contentHash}:${input.documentId ?? 'unmanaged'}:${contentHash}`;
        const result = await context.track(() =>
          knowledgeNoteWrites.writeKnowledgeNote(
            input.operation === 'create'
              ? {
                  operation: 'create',
                  identityId: context.identityId,
                  context,
                  relativePath: input.relativePath,
                  contentMarkdown: input.contentMarkdown,
                  requestId,
                }
              : {
                  operation: 'update',
                  identityId: context.identityId,
                  context,
                  source: input.source,
                  documentId: input.documentId
                    ? KnowledgeDocumentIdSchema.parse(input.documentId)
                    : null,
                  contentMarkdown: input.contentMarkdown,
                  requestId,
                },
          ),
        );
        // Pass the owner receipt through verbatim: its hash covers the
        // persisted bytes, not the Markdown the caller supplied.
        const output = noteResult.parse({
          created: result.receipt.created,
          note: {
            bindingId: result.receipt.bindingId,
            documentId: result.receipt.documentId,
            relativePath: result.receipt.relativePath,
            contentHash: result.receipt.contentHash,
          },
        });
        await context.authorize('knowledge:write');
        return output;
      });
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(value) }],
        structuredContent: value as Record<string, unknown>,
      };
    } catch (error) {
      const parsedCode = GatewayFailureCodeSchema.safeParse(
        error instanceof Error && 'code' in error ? error.code : undefined,
      );
      const code = parsedCode.success
        ? parsedCode.data
        : error instanceof z.ZodError
          ? 'VALIDATION_ERROR'
          : 'INTERNAL_ERROR';
      return {
        isError: true,
        content: [{ type: 'text' as const, text: code }],
        structuredContent: { error: { code } },
      };
    }
  };
  const noteWriteAnnotations = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  server.registerTool(
    'knowledge_note_create',
    {
      description:
        'Create a Markdown note in the currently selected local Vault. The Repository owner assigns the stable document identity and returns the persisted binding, document id and content hash. An existing path is rejected instead of overwritten.',
      inputSchema: z
        .object({
          relativePath: z.string().trim().min(1).max(1024),
          contentMarkdown: z.string().min(1).max(400_000),
        })
        .strict(),
      outputSchema: noteResult,
      annotations: noteWriteAnnotations,
    },
    (input) =>
      writeNote('knowledge_note_create', 'knowledge.note.create', {
        operation: 'create',
        ...input,
      }),
  );
  server.registerTool(
    'knowledge_note_update',
    {
      description:
        'Replace an existing local Vault note. Pass the complete source and documentId returned by knowledge_search or knowledge_get: the owner rejects the write when the Vault, path, document identity or content hash changed. Body frontmatter must not set memoflow_id.',
      inputSchema: z
        .object({
          source: KnowledgeContextSourceSchema,
          documentId: KnowledgeDocumentIdWireSchema.nullable(),
          contentMarkdown: z.string().min(1).max(400_000),
        })
        .strict(),
      outputSchema: noteResult,
      annotations: noteWriteAnnotations,
    },
    (input) =>
      writeNote('knowledge_note_update', 'knowledge.note.update', {
        operation: 'update',
        source: input.source,
        documentId: input.documentId,
        contentMarkdown: input.contentMarkdown,
      }),
  );
}
