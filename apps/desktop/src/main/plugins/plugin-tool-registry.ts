import { z } from 'zod';
import type { LocalAgentToolBridge, LocalToolContext } from '@memoflow/ai';
import type { PluginManifest } from '@memoflow/plugin-contracts';
import { hostOnlyContributionExports } from './plugin-contributions';

type McpServer = Parameters<
  ConstructorParameters<typeof LocalAgentToolBridge>[0]['registerTools']
>[0];
export interface PluginTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodType;
  readonly outputSchema: z.ZodType;
  readonly effect: 'read' | 'propose' | 'write';
  readonly requiredScope: string;
  readonly timeoutMs: number;
  readonly idempotency: 'none' | 'required';
  execute(input: unknown, signal: AbortSignal): Promise<unknown>;
}

/** Caller-owned access constraints. The registry never widens them by name. */
export interface PluginToolAccessOptions {
  /** Require the registered capability to belong to this plugin id. */
  readonly ownerPluginId?: string;
  /** Require this declaration effect, e.g. the host read face accepts `read` only. */
  readonly effect?: PluginTool['effect'];
  /**
   * The reserved UI namespace stays closed unless the caller is the owning UI
   * face. Agent tools and host card reads never set this.
   */
  readonly allowUiOnly?: boolean;
  /**
   * Exports mapped by a context-source or memory contribution are host-only.
   * Only the dedicated host contribution adapter may set this; Agent MCP,
   * cards and plugin UI invoke never do.
   */
  readonly allowHostOnly?: boolean;
}

/**
 * Reusable capability guard for host faces that must validate exact raw
 * capability, owner, current registration entry, generation, caller boundary
 * and the live export grant before executing and again before delivering.
 */
export interface PluginToolAccess {
  readonly pluginId: string;
  readonly capability: string;
  readonly effect: PluginTool['effect'];
  readonly generation: number;
  assert(): void;
}

interface ToolEntry {
  pluginId: string;
  generation: number;
  current: () => number;
  tool: PluginTool;
  /** Mapped by contributes.contextSources/memory: callable only by the host adapter. */
  hostOnly: boolean;
}

interface ToolAccessState {
  readonly entry: ToolEntry;
  readonly access: PluginToolAccess;
  assert(): void;
}

const normalizeCapability = (capability: string) => capability.replace(/[.-]/g, '_');

/** The reserved UI namespace is available only to the owning plugin frame.
 * These tools do not enter the agent MCP exit or host-rendered card surface. */
export function isUiOnlyPluginCapability(pluginId: string, name: string): boolean {
  return name.startsWith(`plugin.${pluginId}.ui.`);
}

/** Mutable per-profile registry, shared with the existing single MCP server. */
export class PluginToolRegistry {
  private readonly tools = new Map<string, ToolEntry>();
  private exportGate: ((pluginId: string, capability: string) => boolean) | undefined;
  /**
   * Live export-grant gate, wired by the composition root to `plugin_grants`.
   * Every execution face (agent tool call, host card read, plugin UI invoke)
   * re-checks it, so revoking an export in Settings stops all of them at
   * once — not only the home card that happened to check grants itself.
   */
  setExportGrantGate(gate: (pluginId: string, capability: string) => boolean) {
    this.exportGate = gate;
  }
  private assertExportGranted(entry: ToolEntry) {
    if (this.exportGate && !this.exportGate(entry.pluginId, entry.tool.name))
      throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
  }
  register(
    manifest: PluginManifest,
    generation: number,
    current: () => number,
    tools: readonly PluginTool[],
  ) {
    if (tools.length > 10) throw new Error('TOOL_LIMIT');
    const hostOnlyExports = hostOnlyContributionExports(manifest);
    const pending = new Map<string, ToolEntry>();
    for (const tool of tools) {
      if (
        !tool.name.startsWith(`plugin.${manifest.id}.`) ||
        !/^plugin\.[a-z0-9_.-]+$/.test(tool.name) ||
        !manifest.capabilities.exports.includes(tool.name)
      )
        throw new Error('NOT_DECLARED');
      if (
        !tool.requiredScope ||
        !Number.isInteger(tool.timeoutMs) ||
        tool.timeoutMs < 1 ||
        tool.timeoutMs > 120000
      )
        throw new Error('INVALID_TOOL');
      const name = normalizeCapability(tool.name);
      if (pending.has(name) || this.tools.has(name)) throw new Error('DUPLICATE_TOOL');
      pending.set(name, {
        pluginId: manifest.id,
        generation,
        current,
        tool,
        hostOnly: hostOnlyExports.has(tool.name),
      });
    }
    for (const [name, entry] of pending) this.tools.set(name, entry);
  }
  unregister(pluginId: string) {
    for (const [name, entry] of this.tools)
      if (entry.pluginId === pluginId) this.tools.delete(name);
  }
  list() {
    return [...this.tools.keys()];
  }
  /**
   * Validates one exact capability for a caller face and returns a guard for
   * re-checking at async boundaries. Different raw capabilities that share a
   * normalized key are never aliases: both the map key and the original
   * `tool.name` must match. M04 host-only faces reuse this check rather than
   * relying on hiding a tool name.
   */
  private createAccess(
    entry: ToolEntry,
    capability: string,
    options: PluginToolAccessOptions,
  ): ToolAccessState {
    const key = normalizeCapability(capability);
    const assert = () => {
      if (
        this.tools.get(key) !== entry ||
        entry.tool.name !== capability ||
        (options.ownerPluginId !== undefined && entry.pluginId !== options.ownerPluginId) ||
        (options.effect !== undefined && entry.tool.effect !== options.effect) ||
        (!options.allowUiOnly && isUiOnlyPluginCapability(entry.pluginId, entry.tool.name)) ||
        (!options.allowHostOnly && entry.hostOnly) ||
        entry.current() !== entry.generation
      )
        throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
      this.assertExportGranted(entry);
    };
    const access: PluginToolAccess = Object.freeze({
      pluginId: entry.pluginId,
      capability,
      effect: entry.tool.effect,
      generation: entry.generation,
      assert,
    });
    return { entry, access, assert };
  }
  private resolveAccess(
    capability: string,
    options: PluginToolAccessOptions = {},
  ): ToolAccessState {
    const entry = this.tools.get(normalizeCapability(capability));
    if (!entry || entry.tool.name !== capability)
      throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
    const state = this.createAccess(entry, capability, options);
    state.assert();
    return state;
  }
  /**
   * Public reusable check path for host-only capability faces (M04): resolves
   * the current registration entry by exact raw capability, then re-runs
   * `assert()` before side effects and before delivering any result.
   */
  checkCapability(capability: string, options: PluginToolAccessOptions = {}): PluginToolAccess {
    return this.resolveAccess(capability, options).access;
  }
  private async invokeWithinBudget(
    access: ToolAccessState,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const { entry } = access;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rejectOnAbort: (() => void) | undefined;
    try {
      if (signal?.aborted) {
        controller.abort();
        throw Object.assign(new Error('UNAVAILABLE'), { code: 'CANCELLED' });
      }
      const parsedInput = entry.tool.inputSchema.parse(input);
      const result = await Promise.race([
        entry.tool.execute(parsedInput, controller.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(Object.assign(new Error('UNAVAILABLE'), { code: 'TIMEOUT' }));
          }, entry.tool.timeoutMs);
          // Cancellation must settle promptly, not only at the timeout budget:
          // a revoked or abandoned call cannot hold the host face open.
          rejectOnAbort = () =>
            reject(Object.assign(new Error('UNAVAILABLE'), { code: 'CANCELLED' }));
          signal?.addEventListener('abort', rejectOnAbort, { once: true });
        }),
      ]);
      if (controller.signal.aborted) {
        throw Object.assign(new Error('UNAVAILABLE'), {
          code: signal?.aborted ? 'CANCELLED' : 'TIMEOUT',
        });
      }
      return result;
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (rejectOnAbort) signal?.removeEventListener('abort', rejectOnAbort);
    }
  }
  private async callWithAccess(
    access: ToolAccessState,
    input: unknown,
    context: LocalToolContext,
  ): Promise<unknown> {
    access.assert();
    if (context.signal.aborted)
      throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
    await context.authorize(access.entry.tool.requiredScope);
    // Authorization is asynchronous: the entry, generation, owner boundary or
    // live grant can change while it is pending. Never start side effects then.
    access.assert();
    if (context.signal.aborted)
      throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
    const result = await this.invokeWithinBudget(access, input, context.signal);
    // A completion that raced a revoke, disable/update or cancellation is
    // discarded before output validation and delivery.
    access.assert();
    return access.entry.tool.outputSchema.parse(result);
  }
  /**
   * Host-facing read face for host-rendered surfaces (summary cards). Only a
   * declared `read` export runs — the host is the caller, so no AI tool context
   * is involved — and the entry is generation- and timeout-bounded like a tool
   * call. Anything missing or stale throws a generic `UNAVAILABLE`.
   */
  async invokeRead(capability: string, input: unknown): Promise<unknown> {
    const access = this.resolveAccess(capability, {
      effect: 'read',
      allowUiOnly: false,
    });
    const result = await this.invokeWithinBudget(access, input ?? {});
    // Re-check after the async export: a grant revoked or generation replaced
    // before delivery must discard the old value instead of returning it.
    access.assert();
    return access.entry.tool.outputSchema.parse(result);
  }
  /**
   * Host-only contribution face (M04): exact raw capability, declared owner and
   * expected read/write effect, with the same M02 generation, grant, timeout,
   * cancellation and input/output checks as every other face. Agent MCP,
   * cards and plugin UI invoke cannot reach this path.
   */
  async invokeHostOnly(
    capability: string,
    input: unknown,
    options: {
      readonly ownerPluginId: string;
      readonly effect: PluginTool['effect'];
      readonly signal: AbortSignal;
    },
  ): Promise<unknown> {
    const access = this.resolveAccess(capability, {
      ownerPluginId: options.ownerPluginId,
      effect: options.effect,
      allowHostOnly: true,
    });
    if (options.signal.aborted) {
      throw Object.assign(new Error('UNAVAILABLE'), { code: 'CANCELLED' });
    }
    access.assert();
    const result = await this.invokeWithinBudget(access, input, options.signal);
    access.assert();
    return access.entry.tool.outputSchema.parse(result);
  }
  /** UI owner face: resolve the same registered implementation used by MCP. */
  async invokeOwned(pluginId: string, capability: string, input: unknown): Promise<unknown> {
    const access = this.resolveAccess(capability, {
      ownerPluginId: pluginId,
      allowUiOnly: true,
    });
    return this.callWithAccess(access, input ?? {}, {
      signal: new AbortController().signal,
      authorize: async () => {},
    } as unknown as LocalToolContext);
  }
  registerTools(server: McpServer, context: LocalToolContext) {
    for (const [name, entry] of this.tools) {
      const { tool, pluginId } = entry;
      if (isUiOnlyPluginCapability(pluginId, tool.name) || entry.hostOnly) continue;
      // Capture the exact registration entry for this server snapshot: an old
      // handler cannot bind to a replacement registered after re-enable.
      const access = this.createAccess(entry, tool.name, { allowUiOnly: false });
      server.registerTool(
        name,
        {
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: {
            readOnlyHint: tool.effect === 'read',
            destructiveHint: tool.effect === 'write',
            idempotentHint: tool.idempotency === 'required',
          },
        },
        async (input) => {
          try {
            const result = await context.track(() => this.callWithAccess(access, input, context));
            return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
          } catch {
            return { isError: true, content: [{ type: 'text' as const, text: 'UNAVAILABLE' }] };
          }
        },
      );
    }
  }
}
