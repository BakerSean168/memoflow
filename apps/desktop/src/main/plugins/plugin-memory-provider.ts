import { z } from 'zod';
import type { MemoryProviderPort } from '@memoflow/ai';
import {
  MemoryCapabilitiesSchema,
  MemoryFailureSchema,
  type MemoryCapabilities,
  type MemoryFailure,
} from '@memoflow/ai-contracts';
import { rememberOperation } from './plugin-memory-declarations';
import type { PluginContribution, PluginContributionKind } from './plugin-contributions';
import type { PluginTool, PluginToolRegistry } from './plugin-tool-registry';

/** The declaration fields a provider adapter needs; lifecycle owns the rest. */
export interface PluginMemoryProviderEntry {
  readonly pluginId: string;
  readonly contribution: PluginContribution;
  readonly contributionKind: PluginContributionKind;
  readonly capabilities: MemoryCapabilities;
}

const ProviderItemSchema = z
  .object({
    id: z.string().min(1),
    text: z.string().refine((value) => value.trim().length > 0),
    truncated: z.boolean(),
  })
  .strict();

const ReadOkSchema = z
  .object({
    status: z.literal('ok'),
    revision: z.string().min(1),
    items: z.array(ProviderItemSchema),
  })
  .strict();
const ReadResultSchema = z.union([MemoryFailureSchema, ReadOkSchema]);
const ProbeOkSchema = z
  .object({
    status: z.literal('ok'),
    capabilities: MemoryCapabilitiesSchema,
    revision: z.string().min(1),
  })
  .strict();
const RememberResultSchema = z.union([
  z.object({ status: z.literal('saved'), revision: z.string().min(1) }).strict(),
  z.object({ status: z.literal('unknown') }).strict(),
  MemoryFailureSchema,
]);

const SearchInputSchema = z
  .object({
    query: z.string(),
    limit: z.number().int().min(0).max(1000),
    maxChars: z.number().int().min(0).max(1_000_000),
  })
  .strict();
const GetInputSchema = z
  .object({
    itemId: z.string().min(1).max(1000).optional(),
    limit: z.number().int().min(0).max(1000),
    maxChars: z.number().int().min(0).max(1_000_000),
  })
  .strict();
const RememberInputSchema = z
  .object({
    text: z.string().min(1),
    expectedRevision: z.string().min(1),
    draftId: z.string().min(1),
  })
  .strict();

const failure = (status: MemoryFailure['status']): MemoryFailure => ({ status });

function errorFailure(error: unknown, callerSignal: AbortSignal, sourceAborted: boolean) {
  if (sourceAborted) return failure('unauthorized');
  if (callerSignal.aborted) return failure('cancelled');
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'TIMEOUT') return failure('timeout');
  if (code === 'CANCELLED') return failure('cancelled');
  if (error instanceof z.ZodError) return failure('failed');
  if (code === 'UNAVAILABLE') return failure('unavailable');
  return failure('failed');
}

function validateReadItems(
  result: z.infer<typeof ReadOkSchema>,
  limit: number,
  maxChars: number,
): boolean {
  if (result.items.length > limit) return false;
  let chars = 0;
  for (const item of result.items) {
    if (item.text.trim().length === 0) return false;
    chars += item.text.length;
  }
  return chars <= maxChars;
}

export function createUnavailableProvider(
  entry: PluginMemoryProviderEntry,
  status: MemoryFailure['status'],
): MemoryProviderPort {
  const result = async () => failure(status);
  const provider = {
    probe: result,
    search: result,
    get: result,
    ...(entry.contributionKind === 'memory' && rememberOperation(entry.contribution)
      ? { remember: result }
      : {}),
  };
  return provider as unknown as MemoryProviderPort;
}

/**
 * The only call adapter for plugin contributions. Every operation validates the
 * declaration, the live generation/grant boundary, the destination reference
 * and the provider's exact return shape before a value can be delivered. A
 * malformed return maps to a typed failure and never enters the catalog.
 */
export function createExportProvider(
  entry: PluginMemoryProviderEntry,
  controller: AbortController,
  destinationRef: string,
  tools: Pick<PluginToolRegistry, 'checkCapability' | 'invokeHostOnly'>,
  assertCurrent: () => boolean,
): MemoryProviderPort {
  const operations = entry.contribution.operations;
  const check = (callerSignal: AbortSignal): MemoryFailure | undefined => {
    if (!assertCurrent()) return failure('unauthorized');
    if (destinationRef !== entry.contribution.id) return failure('unauthorized');
    if (controller.signal.aborted) return failure('unauthorized');
    if (callerSignal.aborted) return failure('cancelled');
    return undefined;
  };
  const callExport = async (
    capability: string,
    input: unknown,
    effect: PluginTool['effect'],
    callerSignal: AbortSignal,
  ) =>
    tools.invokeHostOnly(capability, input, {
      ownerPluginId: entry.pluginId,
      effect,
      signal: AbortSignal.any([callerSignal, controller.signal]),
    });
  const probe = async (signal: AbortSignal) => {
    const pre = check(signal);
    if (pre) return pre;
    const probeOperation = operations.get ? 'get' : 'search';
    const mapped = probeOperation === 'get' ? operations.get : operations.search;
    if (!mapped) return failure('unavailable');
    try {
      const raw = await callExport(
        mapped.export,
        probeOperation === 'get'
          ? { probe: true, limit: 0, maxChars: 0 }
          : { probe: true, query: '', limit: 0, maxChars: 0 },
        'read',
        signal,
      );
      const parsed = ReadResultSchema.safeParse(raw);
      if (!parsed.success) return failure('failed');
      if ('status' in parsed.data && parsed.data.status !== 'ok') return parsed.data;
      const ok = parsed.data as z.infer<typeof ReadOkSchema>;
      if (!validateReadItems(ok, 0, 0)) return failure('failed');
      const post = check(signal);
      if (post) return post;
      return {
        status: 'ok' as const,
        capabilities: entry.capabilities,
        revision: ok.revision,
      };
    } catch (error) {
      return errorFailure(error, signal, controller.signal.aborted);
    }
  };
  const read =
    (operation: 'search' | 'get') =>
    async (input: {
      signal: AbortSignal;
      limit: number;
      maxChars: number;
      query?: string;
      itemId?: string;
    }) => {
      const callerSignal = input.signal;
      const pre = check(callerSignal);
      if (pre) return pre;
      const mapped = operation === 'search' ? operations.search : operations.get;
      if (!mapped) return failure('unavailable');
      const parsedInput =
        operation === 'search'
          ? SearchInputSchema.safeParse({
              query: input.query,
              limit: input.limit,
              maxChars: input.maxChars,
            })
          : GetInputSchema.safeParse({
              itemId: input.itemId,
              limit: input.limit,
              maxChars: input.maxChars,
            });
      if (!parsedInput.success) return failure('failed');
      try {
        const payload =
          operation === 'search'
            ? { query: input.query ?? '', limit: input.limit, maxChars: input.maxChars }
            : {
                ...(input.itemId ? { itemId: input.itemId } : {}),
                limit: input.limit,
                maxChars: input.maxChars,
              };
        const raw = await callExport(mapped.export, payload, 'read', callerSignal);
        const parsed = ReadResultSchema.safeParse(raw);
        if (!parsed.success) return failure('failed');
        if ('status' in parsed.data && parsed.data.status !== 'ok') return parsed.data;
        const ok = parsed.data as z.infer<typeof ReadOkSchema>;
        if (!validateReadItems(ok, input.limit, input.maxChars)) return failure('failed');
        const post = check(callerSignal);
        if (post) return post;
        return ok;
      } catch (error) {
        return errorFailure(error, callerSignal, controller.signal.aborted);
      }
    };
  const remember = async (input: {
    signal: AbortSignal;
    text: string;
    expectedRevision: string;
    draftId: string;
  }) => {
    const callerSignal = input.signal;
    const pre = check(callerSignal);
    if (pre) return pre;
    const mapped = rememberOperation(entry.contribution);
    if (!mapped) return failure('unavailable');
    if (
      !RememberInputSchema.safeParse({
        text: input.text,
        expectedRevision: input.expectedRevision,
        draftId: input.draftId,
      }).success
    ) {
      return failure('failed');
    }
    try {
      const access = tools.checkCapability(mapped.export, {
        ownerPluginId: entry.pluginId,
        effect: 'write',
        allowHostOnly: true,
      });
      access.assert();
    } catch (error) {
      return errorFailure(error, callerSignal, controller.signal.aborted);
    }
    if (callerSignal.aborted) return failure('cancelled');
    if (!assertCurrent()) return failure('unauthorized');
    try {
      const raw = await callExport(
        mapped.export,
        {
          text: input.text,
          expectedRevision: input.expectedRevision,
          draftId: input.draftId,
        },
        'write',
        callerSignal,
      );
      const parsed = RememberResultSchema.safeParse(raw);
      if (!parsed.success) return { status: 'unknown' as const };
      if (parsed.data.status === 'saved' && !assertCurrent()) {
        return { status: 'unknown' as const };
      }
      return parsed.data;
    } catch {
      // After dispatch an exception, timeout or cancellation is ambiguous.
      return { status: 'unknown' as const };
    }
  };
  const provider = {
    probe,
    ...(operations.search ? { search: read('search') } : {}),
    ...(operations.get ? { get: read('get') } : {}),
    ...(entry.capabilities.remember && rememberOperation(entry.contribution)
      ? { remember: remember as NonNullable<MemoryProviderPort['remember']> }
      : {}),
  };
  return provider as MemoryProviderPort;
}
