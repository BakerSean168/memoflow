import { z } from 'zod';
import type { LocalAgentToolBridge, LocalToolContext } from '@memoflow/ai';
import type { PluginManifest } from '@memoflow/plugin-contracts';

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
interface ToolEntry {
  pluginId: string;
  generation: number;
  current: () => number;
  tool: PluginTool;
}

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
      throw new Error('UNAVAILABLE');
  }
  register(
    manifest: PluginManifest,
    generation: number,
    current: () => number,
    tools: readonly PluginTool[],
  ) {
    if (tools.length > 10) throw new Error('TOOL_LIMIT');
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
      const name = tool.name.replace(/[.-]/g, '_');
      if (pending.has(name) || this.tools.has(name)) throw new Error('DUPLICATE_TOOL');
      pending.set(name, { pluginId: manifest.id, generation, current, tool });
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
  private async call(name: string, input: unknown, context: LocalToolContext) {
    const entry = this.tools.get(name);
    if (!entry || entry.current() !== entry.generation) throw new Error('UNAVAILABLE');
    this.assertExportGranted(entry);
    await context.authorize(entry.tool.requiredScope);
    const controller = new AbortController();
    const abort = () => controller.abort();
    context.signal.addEventListener('abort', abort, { once: true });
    if (context.signal.aborted) controller.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        entry.tool.execute(entry.tool.inputSchema.parse(input), controller.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error('UNAVAILABLE'));
          }, entry.tool.timeoutMs);
        }),
      ]);
      if (
        controller.signal.aborted ||
        this.tools.get(name) !== entry ||
        entry.current() !== entry.generation
      )
        throw new Error('UNAVAILABLE');
      this.assertExportGranted(entry);
      return entry.tool.outputSchema.parse(result);
    } finally {
      if (timer) clearTimeout(timer);
      context.signal.removeEventListener('abort', abort);
    }
  }
  /**
   * Host-facing read face for host-rendered surfaces (summary cards). Only a
   * declared `read` export runs — the host is the caller, so no AI tool context
   * is involved — and the entry is generation- and timeout-bounded like a tool
   * call. Anything missing or stale throws a generic `UNAVAILABLE`.
   */
  async invokeRead(capability: string, input: unknown): Promise<unknown> {
    const name = capability.replace(/[.-]/g, '_');
    const entry = this.tools.get(name);
    if (
      !entry ||
      entry.tool.effect !== 'read' ||
      isUiOnlyPluginCapability(entry.pluginId, entry.tool.name)
    )
      throw new Error('UNAVAILABLE');
    if (entry.current() !== entry.generation) throw new Error('UNAVAILABLE');
    this.assertExportGranted(entry);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        entry.tool.execute(entry.tool.inputSchema.parse(input ?? {}), controller.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error('UNAVAILABLE'));
          }, entry.tool.timeoutMs);
        }),
      ]);
      if (
        controller.signal.aborted ||
        this.tools.get(name) !== entry ||
        entry.current() !== entry.generation
      )
        throw new Error('UNAVAILABLE');
      return entry.tool.outputSchema.parse(result);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  /** UI owner face: resolve the same registered implementation used by MCP. */
  async invokeOwned(pluginId: string, capability: string, input: unknown): Promise<unknown> {
    const name = capability.replace(/[.-]/g, '_');
    const entry = this.tools.get(name);
    if (!entry || entry.pluginId !== pluginId || entry.tool.name !== capability)
      throw new Error('UNAVAILABLE');
    return this.call(name, input ?? {}, {
      signal: new AbortController().signal,
      authorize: async () => {},
    } as unknown as LocalToolContext);
  }
  registerTools(server: McpServer, context: LocalToolContext) {
    for (const [name, { tool, pluginId }] of this.tools) {
      if (isUiOnlyPluginCapability(pluginId, tool.name)) continue;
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
            const result = await context.track(() => this.call(name, input, context));
            return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
          } catch {
            return { isError: true, content: [{ type: 'text' as const, text: 'UNAVAILABLE' }] };
          }
        },
      );
    }
  }
}
