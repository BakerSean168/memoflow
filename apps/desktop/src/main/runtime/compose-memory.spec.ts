import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { LocalAgentRepository, LocalAgentRuntime, type MemoryCallContext } from '@memoflow/ai';
import { createLocalAgentSqlite } from '@memoflow/ai/testing';
import { PluginManifestSchema, type PluginManifest } from '@memoflow/plugin-contracts';
import { dataPluginManifest } from '@memoflow/plugin-contracts/fixtures/plugin-packages';
import { PluginRegistry, type PluginInstallation } from '../plugins/plugin-registry';
import { PluginToolRegistry, type PluginTool } from '../plugins/plugin-tool-registry';
import type { McpMemoryConnection, McpMemoryMapping } from '../modules/ai/mcp-memory-provider';
import {
  composeMemory,
  EXTERNAL_MEMORY_SOURCE_ID,
  FILE_MEMORY_SOURCE_ID,
  TEXT_MEMORY_SOURCE_ID,
  type ComposedMemory,
  type ExternalMemoryConfig,
} from './compose-memory';

/**
 * M11 assembly integration: real temporary Markdown files, a real plugin
 * contribution fixture and an isolated fake MCP service run through the
 * composed Profile service — bind, preview, confirm, read back, BYOA turn
 * delivery and receipt — instead of mocks of the service itself.
 */

const profileId = 'p_aaaaaaaaaaaaaaaaaaaaaaaa';
const identityId = 'owner-a';
const agentInstanceId = 'work';

function memoryDb() {
  const db = {
    getAll: async <T>() => [] as T[],
    execute: vi.fn(async () => ({})),
    writeTransaction: async <T>(work: (tx: unknown) => Promise<T>) => work(db),
  };
  return db;
}

function emptyPluginHost() {
  return {
    registry: new PluginRegistry(memoryDb() as never),
    tools: new PluginToolRegistry(),
  };
}

function manifestFor(id: string): PluginManifest {
  const raw = JSON.parse(
    JSON.stringify(dataPluginManifest).replaceAll('demo.data', id),
  ) as typeof dataPluginManifest;
  raw.publisher = { id: id.split('.')[0]! };
  raw.capabilities.exports.push(`plugin.${id}.summary`);
  return PluginManifestSchema.parse(raw);
}

/** Stateful plugin memory fixture: remember appends, reads see it back. */
function pluginHost(id = 'demo.data', generation = 1) {
  const registry = new PluginRegistry(memoryDb() as never);
  const tools = new PluginToolRegistry();
  tools.setExportGrantGate((pluginId, capability) =>
    registry.grantedExports(pluginId).has(capability),
  );
  const manifest = manifestFor(id);
  const installation: PluginInstallation = {
    manifest,
    repository: `https://github.com/${id.replace('.', '/')}`,
    codeDirectory: `/tmp/${id}`,
    state: 'enabled',
    generation,
  };
  registry.installations.set(id, installation);
  const state = { items: [`hello from ${id}`], revision: 1, executions: 0 };
  const pluginTools: PluginTool[] = manifest.capabilities.exports.map((name) => ({
    name,
    description: name,
    inputSchema: z.record(z.string(), z.unknown()),
    outputSchema: z.unknown(),
    effect: name.endsWith('.memory.remember') ? 'write' : 'read',
    requiredScope: name.endsWith('.memory.remember') ? 'plugin:write' : 'plugin:read',
    timeoutMs: 5_000,
    idempotency: 'none',
    execute: async (input: unknown) => {
      state.executions += 1;
      const record = (input ?? {}) as { probe?: boolean; text?: string };
      if (name.endsWith('.memory.remember')) {
        state.items.push(record.text ?? '');
        state.revision += 1;
        return { status: 'saved', revision: `r${state.revision}` };
      }
      if (name.endsWith('.summary')) return { ok: true };
      return {
        status: 'ok',
        revision: `r${state.revision}`,
        items: record.probe
          ? []
          : state.items.map((text, index) => ({
              id: `item-${index + 1}`,
              text,
              truncated: false,
            })),
      };
    },
  }));
  tools.register(manifest, generation, () => installation.generation, pluginTools);
  return { registry, tools, installation, state };
}

/** Isolated fake MCP memory service speaking one declarative mapping. */
function fakeMcp(mapping: McpMemoryMapping) {
  const state = { items: ['external seed'], connects: 0, closes: 0, calls: [] as string[] };
  const toolNames = [mapping.search?.tool, mapping.get?.tool, mapping.remember?.tool].filter(
    (name): name is string => Boolean(name),
  );
  const connect = async (): Promise<McpMemoryConnection> => {
    state.connects += 1;
    return {
      async listTools() {
        return toolNames.map((name) => ({ name }));
      },
      async callTool(name, args) {
        state.calls.push(name);
        if (name === mapping.remember?.tool) {
          const text = Object.values(args).find(
            (value): value is string => typeof value === 'string' && value.length > 20,
          );
          state.items.push(text ?? '');
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
        }
        const query = Object.values(args).find(
          (value): value is string => typeof value === 'string' && value.length > 0,
        );
        const items = state.items
          .filter((text) => !query || name === mapping.get?.tool || text.includes(query))
          .map((text, index) => ({ id: `ext-${index + 1}`, content: text }));
        return {
          content: [{ type: 'text', text: JSON.stringify({ results: items }) }],
        };
      },
      async close() {
        state.closes += 1;
      },
    };
  };
  return { state, connect };
}

describe('composeMemory (M11 assembly)', () => {
  let root: string;
  let storageDir: string;
  const composed: ComposedMemory[] = [];

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'compose-memory-'));
    storageDir = path.join(root, 'profile-storage');
    await fs.mkdir(storageDir, { recursive: true });
  });

  afterEach(async () => {
    await Promise.all(composed.splice(0).map((entry) => entry.dispose()));
    await fs.rm(root, { recursive: true, force: true });
  });

  async function compose(
    options: {
      dialogFile?: string;
      host?: ReturnType<typeof emptyPluginHost> | ReturnType<typeof pluginHost>;
      external?: ExternalMemoryConfig;
      storage?: string;
      profile?: string;
      identity?: string;
      active?: () => boolean;
    } = {},
  ): Promise<ComposedMemory> {
    const host = options.host ?? emptyPluginHost();
    const entry = await composeMemory({
      profileId: options.profile ?? profileId,
      identityId: options.identity ?? identityId,
      storageDir: options.storage ?? storageDir,
      dialogs: {
        showOpenDialog: async () =>
          options.dialogFile
            ? { canceled: false, filePaths: [options.dialogFile] }
            : { canceled: true, filePaths: [] },
      },
      registry: host.registry,
      tools: host.tools,
      isActive: options.active ?? (() => true),
      external: options.external,
    });
    composed.push(entry);
    return entry;
  }

  function ctx(conversationId = 'chat-1'): MemoryCallContext & { conversationId: string } {
    return {
      profileId,
      identityId,
      agentInstanceId,
      conversationId,
      signal: new AbortController().signal,
    };
  }

  async function bindFile(entry: ComposedMemory, conversationId = 'chat-1') {
    const selected = await entry.service.select(ctx(conversationId), {
      agentInstanceId,
      sourceId: FILE_MEMORY_SOURCE_ID,
    });
    if (selected.status !== 'ok') throw new Error(`select failed: ${selected.status}`);
    const bound = await entry.service.bind(ctx(conversationId), {
      agentInstanceId,
      sourceId: FILE_MEMORY_SOURCE_ID,
      access: 'read_write',
      defaultWrite: true,
      input: { kind: 'selection', selectionId: selected.value.selectionId },
    });
    if (bound.status !== 'ok') throw new Error(`bind failed: ${bound.status}`);
    return bound.value;
  }

  it('runs a real Markdown file through bind, preview, confirm, read-back and BYOA receipt', async () => {
    const notesFile = path.join(root, 'memory.md');
    await fs.writeFile(notesFile, '# Notes\n\nseed fact alpha\n', 'utf8');

    // Real BYOA runtime store/conversation so the preview pins the same
    // conversation the turn later delivers into.
    const db = createLocalAgentSqlite();
    const store = new LocalAgentRepository(db);
    const home = path.join(root, 'agent-home');
    await fs.mkdir(home, { recursive: true });
    const executable = path.join(home, process.platform === 'win32' ? 'agent.exe' : 'agent');
    await fs.writeFile(executable, '', { mode: 0o700 });
    await fs.writeFile(path.join(home, 'auth.json'), '{}');
    const connection = await store.createConnection(identityId, {
      driver: 'codex',
      name: 'Fixture',
      executablePath: executable,
      homePath: home,
      enabled: true,
      writeScopes: [],
    });
    const conversation = await store.createConversation(identityId, {
      connectionId: connection.id,
      modelId: 'model',
      name: 'Chat',
    });

    const entry = await compose({ dialogFile: notesFile });
    const discovered = await entry.service.discover(ctx(conversation.id), { agentInstanceId });
    expect(discovered).toMatchObject({ status: 'ok' });
    if (discovered.status !== 'ok') throw new Error('discover failed');
    // Default closed: only built-in local sources, no external service.
    expect(discovered.value.sources.map((source) => source.sourceId)).toEqual([
      FILE_MEMORY_SOURCE_ID,
      TEXT_MEMORY_SOURCE_ID,
    ]);
    expect(discovered.value.bindings).toEqual([]);

    const binding = await bindFile(entry, conversation.id);
    const target = {
      agentInstanceId,
      conversationId: conversation.id,
      bindingId: binding.bindingId,
      bindingVersion: binding.bindingVersion,
    };

    const preview = await entry.service.preview(ctx(conversation.id), {
      ...target,
      operation: 'get',
    });
    if (preview.status !== 'ok') throw new Error(`preview failed: ${preview.status}`);
    expect(preview.value.items.map((item) => item.text).join('\n')).toContain('seed fact alpha');
    // Preview alone never rewrites the user file.
    expect(await fs.readFile(notesFile, 'utf8')).toBe('# Notes\n\nseed fact alpha\n');

    const draft = await entry.service.prepare(ctx(conversation.id), {
      ...target,
      text: 'confirmed assembly fact',
    });
    if (draft.status !== 'ok') throw new Error(`prepare failed: ${draft.status}`);
    expect(await fs.readFile(notesFile, 'utf8')).not.toContain('confirmed assembly fact');
    const confirmed = await entry.service.confirm(ctx(conversation.id), {
      ...target,
      draftId: draft.value.draftId,
    });
    expect(confirmed).toMatchObject({ status: 'saved', sourceId: FILE_MEMORY_SOURCE_ID });
    // Cross-boundary: the real file on disk carries the confirmed text.
    expect(await fs.readFile(notesFile, 'utf8')).toContain('confirmed assembly fact');

    const readBack = await entry.service.preview(ctx(conversation.id), {
      ...target,
      operation: 'get',
    });
    if (readBack.status !== 'ok') throw new Error('read-back preview failed');
    const ref = readBack.value.items[0]!.ref;
    expect(readBack.value.items[0]!.text).toContain('confirmed assembly fact');

    // BYOA delivery: the composed turn port feeds the real runtime, which
    // produces the receipt and persists only the receipt, not the body.
    const runs: unknown[] = [];
    const runtime = new LocalAgentRuntime({
      store,
      cwd: home,
      memoryTurn: entry.service,
      resolveMemoryScope: async (owner, connectionId) =>
        owner === identityId && connectionId === connection.id
          ? { profileId, agentInstanceId }
          : undefined,
      createDriver: () =>
        ({
          async *run(input: unknown) {
            runs.push(input);
            yield { type: 'completed' };
          },
          respond: () => false,
          cancel() {},
          async close() {},
          async probe() {
            return { status: 'ready' as const, models: [{ id: 'model', name: 'Model' }] };
          },
        }) as never,
    });
    const events = await Array.fromAsync(
      runtime.dispatchMessage({
        identityId,
        conversationId: conversation.id,
        content: 'Use my notes',
        memoryRefs: [ref],
      }),
    );
    expect(runs).toHaveLength(1);
    expect(JSON.stringify(runs[0])).toContain('confirmed assembly fact');
    const receipt = (events.at(-1) as { data?: { memoryReceipt?: unknown } }).data?.memoryReceipt;
    expect(receipt).toEqual({
      status: 'delivered',
      items: [{ status: 'delivered', sourceId: FILE_MEMORY_SOURCE_ID, truncated: false }],
    });
    const history = await runtime.listMessages({ identityId, conversationId: conversation.id });
    expect(history.messages.at(-1)?.memoryReceipt).toEqual(receipt);
    expect(JSON.stringify(history.messages)).not.toContain('seed fact alpha');
    await runtime.dispose();
    db.close();
  });

  it('switches the default write target text -> file -> text without moving data', async () => {
    const notesFile = path.join(root, 'switch.md');
    await fs.writeFile(notesFile, 'file seed\n', 'utf8');
    const entry = await compose({ dialogFile: notesFile });

    const textBound = await entry.service.bind(ctx(), {
      agentInstanceId,
      sourceId: TEXT_MEMORY_SOURCE_ID,
      access: 'read_write',
      defaultWrite: true,
      input: { kind: 'text', text: 'plain text seed' },
    });
    if (textBound.status !== 'ok') throw new Error('text bind failed');
    const fileBinding = await bindFile(entry);
    // bindFile made the file the default (bumping the text binding version);
    // switch back to text explicitly with the fresh catalog version.
    const catalog = await entry.service.discover(ctx(), { agentInstanceId });
    if (catalog.status !== 'ok') throw new Error('catalog failed');
    const currentText = catalog.value.bindings.find(
      (binding) => binding.bindingId === textBound.value.bindingId,
    )!;
    const switched = await entry.service.bind(ctx(), {
      agentInstanceId,
      sourceId: TEXT_MEMORY_SOURCE_ID,
      access: 'read_write',
      defaultWrite: true,
      input: {
        kind: 'existing',
        bindingId: currentText.bindingId,
        bindingVersion: currentText.bindingVersion,
      },
    });
    expect(switched.status).toBe('ok');
    const discovered = await entry.service.discover(ctx(), { agentInstanceId });
    if (discovered.status !== 'ok') throw new Error('discover failed');
    const defaults = discovered.value.bindings.filter((binding) => binding.defaultWrite);
    expect(defaults).toHaveLength(1);
    expect(defaults[0]!.sourceId).toBe(TEXT_MEMORY_SOURCE_ID);
    expect(
      discovered.value.bindings.find((binding) => binding.bindingId === fileBinding.bindingId)
        ?.state,
    ).toBe('active');
    // Both destinations keep their own content after switching.
    expect(await fs.readFile(notesFile, 'utf8')).toBe('file seed\n');
    const textPreview = await entry.service.preview(ctx(), {
      agentInstanceId,
      conversationId: 'chat-1',
      bindingId: defaults[0]!.bindingId,
      bindingVersion: defaults[0]!.bindingVersion,
      operation: 'get',
    });
    if (textPreview.status !== 'ok') throw new Error('text preview failed');
    expect(textPreview.value.items[0]!.text).toContain('plain text seed');
  });

  it('keeps bindings across restart, isolates Profiles and invalidates on dispose', async () => {
    const notesFile = path.join(root, 'restart.md');
    await fs.writeFile(notesFile, 'durable seed\n', 'utf8');
    const first = await compose({ dialogFile: notesFile });
    const binding = await bindFile(first);
    await first.dispose();

    // Disposed composition fails closed; the user file is untouched.
    const afterDispose = await first.service.discover(ctx(), { agentInstanceId });
    expect(afterDispose.status).not.toBe('ok');
    expect(await fs.readFile(notesFile, 'utf8')).toBe('durable seed\n');

    const restarted = await compose({ dialogFile: notesFile });
    const discovered = await restarted.service.discover(ctx(), { agentInstanceId });
    if (discovered.status !== 'ok') throw new Error('discover after restart failed');
    expect(discovered.value.bindings).toEqual([
      expect.objectContaining({ bindingId: binding.bindingId, state: 'active' }),
    ]);
    const preview = await restarted.service.preview(ctx(), {
      agentInstanceId,
      conversationId: 'chat-1',
      bindingId: binding.bindingId,
      bindingVersion: binding.bindingVersion,
      operation: 'get',
    });
    if (preview.status !== 'ok') throw new Error('preview after restart failed');
    expect(preview.value.items[0]!.text).toContain('durable seed');

    // Another Profile sees none of this Profile's bindings.
    const otherStorage = path.join(root, 'other-storage');
    await fs.mkdir(otherStorage, { recursive: true });
    const other = await compose({
      dialogFile: notesFile,
      storage: otherStorage,
      profile: 'p_bbbbbbbbbbbbbbbbbbbbbbbb',
      identity: 'owner-b',
    });
    const otherDiscovered = await other.service.discover(
      {
        profileId: 'p_bbbbbbbbbbbbbbbbbbbbbbbb',
        identityId: 'owner-b',
        agentInstanceId,
        signal: new AbortController().signal,
      },
      { agentInstanceId },
    );
    if (otherDiscovered.status !== 'ok') throw new Error('other discover failed');
    expect(otherDiscovered.value.bindings).toEqual([]);

    // Revoke stops reads immediately and keeps the original file.
    const revoked = await restarted.service.revoke(ctx(), {
      agentInstanceId,
      bindingId: binding.bindingId,
      bindingVersion: binding.bindingVersion,
    });
    expect(revoked.status).toBe('ok');
    const afterRevoke = await restarted.service.preview(ctx(), {
      agentInstanceId,
      conversationId: 'chat-1',
      bindingId: binding.bindingId,
      bindingVersion: binding.bindingVersion,
      operation: 'get',
    });
    expect(afterRevoke.status).toBe('unauthorized');
    expect(await fs.readFile(notesFile, 'utf8')).toBe('durable seed\n');
  });

  it('keeps plugin memory closed until explicit bind, then survives restart generation rotation', async () => {
    const host = pluginHost('demo.data', 1);
    const entry = await compose({ host });

    const discovered = await entry.service.discover(ctx(), { agentInstanceId });
    if (discovered.status !== 'ok') throw new Error('discover failed');
    // Listed for consent, but not usable and never executed before bind.
    expect(discovered.value.sources.some((source) => source.sourceId === 'demo.data.memory')).toBe(
      true,
    );
    expect(host.state.executions).toBe(0);

    const selected = await entry.service.select(ctx(), {
      agentInstanceId,
      sourceId: 'demo.data.memory',
    });
    if (selected.status !== 'ok') throw new Error(`plugin select failed: ${selected.status}`);
    expect(host.state.executions).toBe(0);

    const bound = await entry.service.bind(ctx(), {
      agentInstanceId,
      sourceId: 'demo.data.memory',
      access: 'read',
      defaultWrite: false,
      input: { kind: 'selection', selectionId: selected.value.selectionId },
    });
    if (bound.status !== 'ok') throw new Error(`plugin bind failed: ${bound.status}`);
    const target = {
      agentInstanceId,
      conversationId: 'chat-1',
      bindingId: bound.value.bindingId,
      bindingVersion: bound.value.bindingVersion,
    };
    const preview = await entry.service.preview(ctx(), {
      ...target,
      operation: 'search',
      query: 'hello',
    });
    if (preview.status !== 'ok') throw new Error(`plugin preview failed: ${preview.status}`);
    expect(preview.value.items[0]!.text).toContain('hello from demo.data');
    // Read binding cannot prepare a write even though the host grant exists.
    const prepare = await entry.service.prepare(ctx(), { ...target, text: 'nope' });
    expect(prepare.status).toBe('unauthorized');
    await entry.dispose();

    // Restart: registry generation rotates (as PluginRegistry.load does),
    // tools re-register, and the persisted grant + binding stay active.
    const restartedHost = pluginHost('demo.data', 2);
    restartedHost.state.items = host.state.items;
    const restarted = await compose({ host: restartedHost });
    const rediscovered = await restarted.service.discover(ctx(), { agentInstanceId });
    if (rediscovered.status !== 'ok') throw new Error('rediscover failed');
    expect(rediscovered.value.bindings).toEqual([
      expect.objectContaining({ bindingId: bound.value.bindingId, state: 'active' }),
    ]);
    const repreview = await restarted.service.preview(ctx(), {
      ...target,
      operation: 'search',
      query: 'hello',
    });
    expect(repreview.status).toBe('ok');

    // Disabling the plugin invalidates the source; binding reports it.
    restartedHost.installation.state = 'disabled';
    restartedHost.installation.generation += 1;
    restartedHost.tools.unregister('demo.data');
    const afterDisable = await restarted.service.discover(ctx(), { agentInstanceId });
    if (afterDisable.status !== 'ok') throw new Error('discover after disable failed');
    expect(afterDisable.value.bindings[0]!.state).not.toBe('active');
    const blocked = await restarted.service.preview(ctx(), {
      ...target,
      operation: 'search',
      query: 'hello',
    });
    expect(blocked.status).not.toBe('ok');
  });

  it('connects to the external service only after bind and swaps mappings declaratively', async () => {
    const mapping: McpMemoryMapping = {
      search: {
        tool: 'mnemosyne_recall',
        args: { query: '{query}', limit: '{limit}', bank: '{bank}' },
      },
      get: { tool: 'mnemosyne_get', args: { memory_id: '{itemId}', bank: '{bank}' } },
      remember: {
        tool: 'mnemosyne_remember',
        args: { content: '{text}', bank: '{bank}', source: 'memoflow', scope: 'global' },
      },
    };
    const fake = fakeMcp(mapping);
    const entry = await compose({
      external: {
        endpoint: 'http://127.0.0.1:9/mcp',
        bank: 'isolated-bank',
        connect: fake.connect,
        mapping,
      },
    });
    const discovered = await entry.service.discover(ctx(), { agentInstanceId });
    if (discovered.status !== 'ok') throw new Error('discover failed');
    expect(
      discovered.value.sources.some((source) => source.sourceId === EXTERNAL_MEMORY_SOURCE_ID),
    ).toBe(true);
    const selected = await entry.service.select(ctx(), {
      agentInstanceId,
      sourceId: EXTERNAL_MEMORY_SOURCE_ID,
    });
    if (selected.status !== 'ok') throw new Error('external select failed');
    // Cold start / unbound: zero connections before an authorized preview.
    expect(fake.state.connects).toBe(0);
    const bound = await entry.service.bind(ctx(), {
      agentInstanceId,
      sourceId: EXTERNAL_MEMORY_SOURCE_ID,
      access: 'read_write',
      defaultWrite: true,
      input: { kind: 'selection', selectionId: selected.value.selectionId },
    });
    if (bound.status !== 'ok') throw new Error('external bind failed');
    expect(fake.state.connects).toBe(0);
    const target = {
      agentInstanceId,
      conversationId: 'chat-1',
      bindingId: bound.value.bindingId,
      bindingVersion: bound.value.bindingVersion,
    };
    const preview = await entry.service.preview(ctx(), {
      ...target,
      operation: 'search',
      query: 'external',
    });
    if (preview.status !== 'ok') throw new Error(`external preview failed: ${preview.status}`);
    expect(preview.value.items[0]!.text).toContain('external seed');
    expect(fake.state.connects).toBe(1);

    const draft = await entry.service.prepare(ctx(), {
      ...target,
      text: 'confirmed external assembly fact',
    });
    if (draft.status !== 'ok') throw new Error('external prepare failed');
    const confirmed = await entry.service.confirm(ctx(), {
      ...target,
      draftId: draft.value.draftId,
    });
    expect(confirmed).toMatchObject({ status: 'saved' });
    expect(fake.state.items).toContain('confirmed external assembly fact');
    await entry.dispose();
    expect(fake.state.closes).toBeGreaterThan(0);

    // Same composition, another legal mapping with different tool names:
    // no provider-specific branch in the assembly.
    const otherMapping: McpMemoryMapping = {
      search: { tool: 'notes_find', args: { q: '{query}', n: '{limit}', ns: '{bank}' } },
      remember: { tool: 'notes_add', args: { body: '{text}', ns: '{bank}' } },
    };
    const otherFake = fakeMcp(otherMapping);
    const otherStorage = path.join(root, 'swap-storage');
    await fs.mkdir(otherStorage, { recursive: true });
    const swapped = await compose({
      storage: otherStorage,
      external: {
        endpoint: 'http://127.0.0.1:10/mcp',
        bank: 'other-bank',
        connect: otherFake.connect,
        mapping: otherMapping,
        displayName: 'Other notes',
      },
    });
    const swapSelected = await swapped.service.select(ctx(), {
      agentInstanceId,
      sourceId: EXTERNAL_MEMORY_SOURCE_ID,
    });
    if (swapSelected.status !== 'ok') throw new Error('swap select failed');
    const swapBound = await swapped.service.bind(ctx(), {
      agentInstanceId,
      sourceId: EXTERNAL_MEMORY_SOURCE_ID,
      access: 'read_write',
      defaultWrite: true,
      input: { kind: 'selection', selectionId: swapSelected.value.selectionId },
    });
    if (swapBound.status !== 'ok') throw new Error('swap bind failed');
    const swapPreview = await swapped.service.preview(ctx(), {
      agentInstanceId,
      conversationId: 'chat-1',
      bindingId: swapBound.value.bindingId,
      bindingVersion: swapBound.value.bindingVersion,
      operation: 'search',
      query: 'external',
    });
    expect(swapPreview.status).toBe('ok');
    expect(otherFake.state.calls).toContain('notes_find');
  });

  it('keeps legacy plugins without memory contributions out of the catalog', async () => {
    const host = emptyPluginHost();
    const manifest = PluginManifestSchema.parse({
      manifestVersion: 1,
      id: 'legacy.notes',
      version: '1.0.0',
      publisher: { id: 'legacy' },
      engines: { memoflowPluginApi: '^1.0.0' },
      platforms: ['desktop'],
      artifacts: ['ui/index.html'],
      ui: { entry: 'ui/index.html', bridge: 1 },
      capabilities: { imports: [], exports: [] },
      context: { datasets: [] },
      contributes: {},
    });
    host.registry.installations.set('legacy.notes', {
      manifest,
      repository: 'https://github.com/legacy/notes',
      codeDirectory: '/tmp/legacy.notes',
      state: 'enabled',
      generation: 1,
    });
    const entry = await compose({ host });
    const discovered = await entry.service.discover(ctx(), { agentInstanceId });
    if (discovered.status !== 'ok') throw new Error('discover failed');
    expect(discovered.value.sources.map((source) => source.sourceId)).toEqual([
      FILE_MEMORY_SOURCE_ID,
      TEXT_MEMORY_SOURCE_ID,
    ]);
    expect(entry.discoverPluginSources()).toEqual([]);
  });
});
