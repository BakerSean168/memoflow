import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { PluginManifestSchema } from '@memoflow/plugin-contracts';
import { dataPluginManifest } from '@memoflow/plugin-contracts/fixtures/plugin-packages';
import { PluginToolRegistry, type PluginTool } from './plugin-tool-registry';

/**
 * Host-only contribution exports (mapped by `contributes.contextSources` /
 * `contributes.memory`) must never become public Agent/MCP tools. These tests
 * lock the whole isolation chain: the registry knows the exports are host-only,
 * `registerTools` skips them, and the host/UI access faces refuse them.
 */
const HOST_ONLY_EXPORTS = [
  'plugin.demo.data.notes.search',
  'plugin.demo.data.notes.get',
  'plugin.demo.data.memory.search',
  'plugin.demo.data.memory.get',
  'plugin.demo.data.memory.remember',
] as const;
const PUBLIC_EXPORT = 'plugin.demo.data.summary';

const normalize = (capability: string) => capability.replace(/[.-]/g, '_');

type Handler = (input: Record<string, unknown>) => Promise<{
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}>;

function fakeMcpServer() {
  const handlers = new Map<string, Handler>();
  return {
    handlers,
    registerTool: vi.fn((name: string, _config: unknown, handler: Handler) => {
      handlers.set(name, handler);
    }),
  };
}

const toolContext = () =>
  ({
    authorize: vi.fn(async () => {}),
    track: async <T>(work: () => Promise<T>) => work(),
    signal: new AbortController().signal,
  }) as never;

function buildManifest() {
  const raw = structuredClone(dataPluginManifest);
  raw.capabilities.exports = [...raw.capabilities.exports, PUBLIC_EXPORT];
  return PluginManifestSchema.parse(raw);
}

function setup() {
  const execute = vi.fn(async () => ({ ok: true }));
  const makeTool = (name: string): PluginTool => ({
    name,
    description: name,
    inputSchema: z.object({}).passthrough(),
    outputSchema: z.object({ ok: z.boolean() }),
    effect: 'read',
    requiredScope: 'plugin:read',
    timeoutMs: 1000,
    idempotency: 'none',
    execute,
  });
  const manifest = buildManifest();
  const registry = new PluginToolRegistry();
  registry.register(manifest, 1, () => 1, [...HOST_ONLY_EXPORTS, PUBLIC_EXPORT].map(makeTool));
  return { registry, manifest, execute };
}

describe('host-only contribution export isolation', () => {
  it('treats every memory and context-source export as host-only, leaving only public exports', () => {
    const { registry } = setup();
    const registered = registry.list();
    for (const hostOnly of HOST_ONLY_EXPORTS) expect(registered).toContain(normalize(hostOnly));
    expect(registered).toContain(normalize(PUBLIC_EXPORT));
  });

  it('never registers a host-only memory or context tool on the public MCP server', () => {
    const { registry } = setup();
    const server = fakeMcpServer();
    registry.registerTools(server as never, toolContext());

    const exposed = [...server.handlers.keys()];
    expect(exposed).toContain(normalize(PUBLIC_EXPORT));
    for (const hostOnly of HOST_ONLY_EXPORTS) expect(exposed).not.toContain(normalize(hostOnly));

    // They stay registered capabilities (host-facing), just not on the Agent exit.
    expect(registry.list()).toEqual(expect.arrayContaining(HOST_ONLY_EXPORTS.map(normalize)));
  });

  it('refuses host-only capabilities on the host read and UI owner faces', async () => {
    const { registry, execute } = setup();

    await expect(registry.invokeRead('plugin.demo.data.memory.search', {})).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
    await expect(
      registry.invokeOwned('demo.data', 'plugin.demo.data.notes.get', {}),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(execute).not.toHaveBeenCalled();

    // A non-host-only export on the same faces still executes.
    await expect(registry.invokeRead(PUBLIC_EXPORT, {})).resolves.toEqual({ ok: true });
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
