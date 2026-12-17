import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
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
import { DesktopMemoryBindingStore } from '../modules/ai/memory-binding-store';
import type { McpMemoryConnection, McpMemoryMapping } from '../modules/ai/mcp-memory-provider';
import { createMcpMemoryProvider } from '../modules/ai/mcp-memory-provider';
import { HINDSIGHT_RECEIPT_ADAPTER } from '../modules/ai/hindsight-memory';
import {
  composeMemory,
  EXTERNAL_MEMORY_SOURCE_ID,
  FILE_MEMORY_SOURCE_ID,
  TEXT_MEMORY_SOURCE_ID,
  type ComposedMemory,
  type ExternalMemoryConfig,
  type ExternalMemorySourceConfig,
} from './compose-memory';
import { memoryServiceSourceId } from '../modules/ai/memory-service-store';
import { DesktopMemoryServiceStore } from '../modules/ai/memory-service-store';
import { DesktopMemoryCredentialStore } from '../modules/ai/memory-credential-store';
import { createMemoryServiceSettingsService } from '../modules/ai/memory-service-settings';
import { createMemoryServiceBindingPort } from '../modules/ai/memory-service-binding';
import { createMemoryIpcClient } from '@memoflow/ai-client';
import { createAIElectronModule } from '@memoflow/ai/electron';
import type { IElectronModuleContext } from '@memoflow/desktop-contracts';
import type { IResultIpcClient } from '@memoflow/ipc-client';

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
function pluginHost(id = 'demo.data', generation = 1, installationId = 'test-installation') {
  const registry = new PluginRegistry(memoryDb() as never);
  const tools = new PluginToolRegistry();
  tools.setExportGrantGate((pluginId, capability) =>
    registry.grantedExports(pluginId).has(capability),
  );
  const manifest = manifestFor(id);
  const installation: PluginInstallation = {
    installationId,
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
function fakeMcp(mapping: McpMemoryMapping, options: { readonly receipt?: unknown } = {}) {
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
          if (options.receipt !== undefined) {
            return { structuredContent: options.receipt };
          }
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
      externalServices?: readonly ExternalMemorySourceConfig[];
      storage?: string;
      profile?: string;
      identity?: string;
      active?: () => boolean;
      now?: () => number;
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
      ...(options.externalServices ? { externalServices: options.externalServices } : {}),
      now: options.now,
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

  it('rejects a replacement file between selection and binding', async () => {
    const filename = path.join(root, 'project.md');
    await fs.writeFile(filename, 'original');
    const { service } = await compose({ dialogFile: filename });
    const target = { agentInstanceId, sourceId: FILE_MEMORY_SOURCE_ID };
    const pick = await service.select(ctx(), target);
    if (pick.status !== 'ok') throw new Error(pick.status);
    await fs.rename(filename, filename + '.old');
    await fs.writeFile(filename, 'replacement');
    const result = await service.bind(ctx(), {
      ...target,
      access: 'read_write',
      defaultWrite: true,
      input: { kind: 'selection', selectionId: pick.value.selectionId },
    });
    expect(result.status).toBe('conflict');
    expect(await service.discover(ctx(), { agentInstanceId })).toMatchObject({
      value: { bindings: [] },
    });
  });

  it('allows in-place edits but rejects file replacement after restart', async () => {
    const filename = path.join(root, 'project.md');
    await fs.writeFile(filename, 'original');
    const entry = await compose({ dialogFile: filename });
    const { bindingId, bindingVersion } = await bindFile(entry);
    const target = { agentInstanceId, conversationId: 'chat-1', bindingId, bindingVersion };
    await fs.appendFile(filename, ' edited');
    expect(await entry.service.preview(ctx(), { ...target, operation: 'get' })).toMatchObject({
      status: 'ok',
      value: { items: [{ text: 'original edited' }] },
    });
    await entry.dispose();
    await fs.rename(filename, filename + '.old');
    await fs.writeFile(filename, 'replacement');
    const { service } = await compose();
    expect(await service.preview(ctx(), { ...target, operation: 'get' })).toEqual({
      status: 'conflict',
    });
    expect(await service.prepare(ctx(), { ...target, text: 'new' })).toEqual({
      status: 'conflict',
    });
    expect(await fs.readFile(filename, 'utf8')).toBe('replacement');
  });

  it('does not transfer a plugin binding across uninstall and reinstall', async () => {
    const host = pluginHost();
    const entry = await compose({ host });
    const target = { agentInstanceId, sourceId: 'demo.data.memory' };
    const picked = await entry.service.select(ctx(), target);
    if (picked.status !== 'ok') throw new Error(picked.status);
    const grant = await entry.service.bind(ctx(), {
      ...target,
      access: 'read_write',
      defaultWrite: true,
      input: { kind: 'selection', selectionId: picked.value.selectionId },
    });
    if (grant.status !== 'ok') throw new Error(grant.status);
    host.tools.unregister('demo.data');
    await host.registry.remove('demo.data');
    expect(entry.discoverPluginSources()).toHaveLength(0);
    await entry.dispose();
    const fresh = pluginHost('demo.data', 2);
    fresh.installation.installationId = 'second-installation';
    const next = await compose({ host: fresh });
    const result = await next.service.preview(ctx(), {
      agentInstanceId,
      conversationId: 'chat-1',
      bindingId: grant.value.bindingId,
      bindingVersion: grant.value.bindingVersion,
      operation: 'search',
      query: 'hello',
    });
    expect(result.status).toBe('unauthorized');
    expect(fresh.state.executions).toBe(0);
  });

  it('only creates text files for committed bindings', async () => {
    const { service } = await compose();
    const bind = (text: string) =>
      service.bind(ctx(), {
        agentInstanceId,
        sourceId: TEXT_MEMORY_SOURCE_ID,
        access: 'read',
        defaultWrite: false,
        input: { kind: 'text', text },
      });
    const results = await Promise.all([bind('one'), bind('two')]);
    expect(results.filter((result) => result.status === 'ok')).toHaveLength(1);
    const directory = path.join(storageDir, 'memory', 'text');
    const files = await fs.readdir(directory);
    expect(files).toHaveLength(1);
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('rename failed'));
    try {
      expect((await bind('unpublished')).status).toBe('failed');
      expect(await fs.readdir(directory)).toEqual(files);
    } finally {
      rename.mockRestore();
    }
    const save = vi
      .spyOn(DesktopMemoryBindingStore.prototype, 'save')
      .mockRejectedValueOnce(new Error('disk full'));
    try {
      expect((await bind('uncommitted')).status).toBe('failed');
      expect(await fs.readdir(directory)).toEqual(files);
    } finally {
      save.mockRestore();
    }
  });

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

  it('M14: a replaced file path cannot inherit consent across a restart', async () => {
    const notesFile = path.join(root, 'identity.md');
    const movedFile = path.join(root, 'identity-moved.md');
    const original = '# Identity\nsame bytes\n';
    await fs.writeFile(notesFile, original, 'utf8');
    const first = await compose({ dialogFile: notesFile });
    const binding = await bindFile(first);
    await first.dispose();

    // Replace the path with a different file that has identical bytes.
    await fs.rename(notesFile, movedFile);
    await fs.writeFile(notesFile, original, 'utf8');

    const restarted = await compose({ dialogFile: notesFile });
    const discovered = await restarted.service.discover(ctx(), { agentInstanceId });
    if (discovered.status !== 'ok') throw new Error('discover failed');
    const restored = discovered.value.bindings.find((row) => row.bindingId === binding.bindingId);
    // The durable binding still exists but its destination is a different file.
    expect(restored).toBeDefined();
    const preview = await restarted.service.preview(ctx(), {
      agentInstanceId,
      conversationId: 'chat-1',
      bindingId: binding.bindingId,
      bindingVersion: binding.bindingVersion,
      operation: 'get',
    });
    expect(preview.status).toBe('conflict');
    const draft = await restarted.service.prepare(ctx(), {
      agentInstanceId,
      conversationId: 'chat-1',
      bindingId: binding.bindingId,
      bindingVersion: binding.bindingVersion,
      text: 'must not land',
    });
    expect(draft.status).toBe('conflict');
    expect(await fs.readFile(notesFile, 'utf8')).toBe(original);
    expect(await fs.readFile(movedFile, 'utf8')).toBe(original);

    // Selecting the same path again is a fresh consent for the new file.
    const rebound = await bindFile(restarted);
    expect(rebound.bindingId).not.toBe(binding.bindingId);
    const afterRebind = await restarted.service.preview(ctx(), {
      agentInstanceId,
      conversationId: 'chat-1',
      bindingId: rebound.bindingId,
      bindingVersion: rebound.bindingVersion,
      operation: 'get',
    });
    expect(afterRebind.status).toBe('ok');
  });

  it('M14: a text binding whose commit fails leaves no unbound text file', async () => {
    const textDirectory = path.join(storageDir, 'memory', 'text');
    const entry = await compose();
    const bound = await bindTextFor(entry, agentInstanceId, 'kept text');
    const files = await fs.readdir(textDirectory);
    expect(files).toEqual([expect.stringMatching(/^[0-9a-f-]{36}\.md$/u)]);
    expect(await fs.readFile(path.join(textDirectory, files[0]!), 'utf8')).toBe('kept text\n');
    const preview = await previewFor(
      entry,
      agentInstanceId,
      await freshBinding(entry, agentInstanceId, bound.bindingId),
    );
    expect(preview.items[0]!.text).toContain('kept text');
    await entry.dispose();

    // Make the binding store unwritable so the binding commit cannot land: the
    // text file written for it must be discarded instead of left unbound.
    const bindingsPath = path.join(storageDir, 'memory', 'bindings');
    await fs.chmod(bindingsPath, 0o500);
    const blocked = await compose();
    let failed: { status: string };
    try {
      failed = await blocked.service.bind(ctx(), {
        agentInstanceId,
        sourceId: TEXT_MEMORY_SOURCE_ID,
        access: 'read_write',
        defaultWrite: false,
        input: { kind: 'text', text: 'must not survive' },
      });
    } finally {
      await fs.chmod(bindingsPath, 0o700);
    }
    expect(failed.status).not.toBe('ok');
    expect(await fs.readdir(textDirectory)).toEqual(files);
    expect(await fs.readFile(path.join(textDirectory, files[0]!), 'utf8')).toBe('kept text\n');

    // An unauthorized bind attempt never reaches the file source at all.
    const denied = await blocked.service.bind(
      ctxFor(agentInstanceId, 'chat-1', 'p_bbbbbbbbbbbbbbbbbbbbbbbb', identityId),
      {
        agentInstanceId,
        sourceId: TEXT_MEMORY_SOURCE_ID,
        access: 'read_write',
        defaultWrite: false,
        input: { kind: 'text', text: 'must not be written' },
      },
    );
    expect(denied.status).toBe('unauthorized');
    expect(await fs.readdir(textDirectory)).toEqual(files);
  });

  it('releases its supervisor subscription exactly once across repeated Profile teardown', async () => {
    const host = pluginHost('demo.data', 1);
    const entry = await compose({ host });
    const listeners = new Set<(pluginId: string) => void>();
    const unsubscribed = vi.fn((listener: (pluginId: string) => void) => {
      listeners.delete(listener);
    });
    entry.attachSupervisor({
      addInvalidationListener: (listener) => {
        listeners.add(listener);
        return () => unsubscribed(listener);
      },
    });
    expect(listeners.size).toBe(1);

    // Invalidation from the supervisor still reaches the composed manager.
    for (const listener of listeners) listener('demo.data');
    await entry.dispose();
    expect(listeners.size).toBe(0);
    expect(unsubscribed).toHaveBeenCalledOnce();

    // A second dispose (Profile switch racing window close) must not release
    // the subscription again, and a late attach stays a no-op.
    await entry.dispose();
    expect(unsubscribed).toHaveBeenCalledOnce();
    entry.attachSupervisor({
      addInvalidationListener: (listener) => {
        listeners.add(listener);
        return () => unsubscribed(listener);
      },
    });
    expect(listeners.size).toBe(0);
    expect(unsubscribed).toHaveBeenCalledOnce();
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

  it('derives plugin permissions from durable bindings and drops the last grant on revoke', async () => {
    const entry = await compose({ host: pluginHost() });
    const sourceId = 'demo.data.memory';
    const authorization = () =>
      entry.discoverPluginSources().find((s) => s.contributionId === sourceId)?.authorization;
    const selected = await entry.service.select(ctx(), { agentInstanceId, sourceId });
    if (selected.status !== 'ok') throw new Error(selected.status);
    expect(authorization()).toBeUndefined();
    const bound = await entry.service.bind(ctx(), {
      agentInstanceId,
      sourceId,
      access: 'read',
      defaultWrite: false,
      input: { kind: 'selection', selectionId: selected.value.selectionId },
    });
    if (bound.status !== 'ok') throw new Error(bound.status);
    expect(authorization()).toBe('read');
    const { bindingId, bindingVersion } = bound.value;
    expect(
      (await entry.service.revoke(ctx(), { agentInstanceId, bindingId, bindingVersion })).status,
    ).toBe('ok');
    expect(authorization()).toBeUndefined();
    await entry.dispose();
    const reopened = await compose({ host: pluginHost() });
    expect(
      reopened.discoverPluginSources().find((s) => s.contributionId === sourceId)?.authorization,
    ).toBeUndefined();
  });

  it('derives multi-Agent plugin authorization across downgrade, last revoke and restart', async () => {
    const host = pluginHost('demo.data', 1);
    const entry = await compose({ host });
    const sourceId = 'demo.data.memory';
    const discovery = (target: ComposedMemory) =>
      target.discoverPluginSources().find((source) => source.contributionId === sourceId);
    const workBinding = await bindSelectedFor(entry, agentInstanceId, sourceId);
    expect(discovery(entry)).toMatchObject({
      authorization: 'read_write',
      available: true,
      capabilities: { search: true, get: true, remember: true },
    });
    const otherBinding = await bindSelectedFor(entry, otherAgentInstanceId, sourceId);
    expect(discovery(entry)?.authorization).toBe('read_write');

    // Revoking one read_write Agent leaves the other read_write grant in force.
    const workFresh = await freshBinding(entry, agentInstanceId, workBinding.bindingId);
    expect(
      (
        await entry.service.revoke(ctxFor(agentInstanceId), {
          agentInstanceId,
          bindingId: workFresh.bindingId,
          bindingVersion: workFresh.bindingVersion,
        })
      ).status,
    ).toBe('ok');
    expect(discovery(entry)).toMatchObject({
      authorization: 'read_write',
      capabilities: { search: true, get: true, remember: true },
    });

    // Downgrading the remaining Agent to read drops the write face everywhere.
    const otherFresh = await freshBinding(entry, otherAgentInstanceId, otherBinding.bindingId);
    const downgraded = await entry.service.bind(ctxFor(otherAgentInstanceId), {
      agentInstanceId: otherAgentInstanceId,
      sourceId,
      access: 'read',
      defaultWrite: false,
      input: {
        kind: 'existing',
        bindingId: otherFresh.bindingId,
        bindingVersion: otherFresh.bindingVersion,
      },
    });
    expect(downgraded.status).toBe('ok');
    expect(discovery(entry)).toMatchObject({
      authorization: 'read',
      available: true,
      capabilities: { search: true, get: true },
    });
    expect(discovery(entry)?.capabilities.remember).toBeUndefined();
    const readTarget = await freshBinding(entry, otherAgentInstanceId, otherBinding.bindingId);
    const preview = await entry.service.preview(ctxFor(otherAgentInstanceId), {
      ...targetOf(otherAgentInstanceId, readTarget),
      operation: 'get',
    });
    expect(preview.status).toBe('ok');

    // The surviving read grant persists across restart with a rotated generation.
    await entry.dispose();
    const restartedHost = pluginHost('demo.data', 2);
    restartedHost.state.items = host.state.items;
    const restarted = await compose({ host: restartedHost });
    expect(discovery(restarted)).toMatchObject({
      authorization: 'read',
      capabilities: { search: true, get: true },
    });
    const readAfterRestart = await freshBinding(
      restarted,
      otherAgentInstanceId,
      otherBinding.bindingId,
    );
    expect(
      (
        await restarted.service.preview(ctxFor(otherAgentInstanceId), {
          ...targetOf(otherAgentInstanceId, readAfterRestart),
          operation: 'get',
        })
      ).status,
    ).toBe('ok');

    // Revoking the last binding clears authorization and stays clear on restart.
    expect(
      (
        await restarted.service.revoke(ctxFor(otherAgentInstanceId), {
          agentInstanceId: otherAgentInstanceId,
          bindingId: readAfterRestart.bindingId,
          bindingVersion: readAfterRestart.bindingVersion,
        })
      ).status,
    ).toBe('ok');
    expect(discovery(restarted)?.authorization).toBeUndefined();
    expect(discovery(restarted)?.available).toBe(false);
    await restarted.dispose();
    const reopened = await compose({ host: pluginHost('demo.data', 3) });
    expect(discovery(reopened)?.authorization).toBeUndefined();
    expect(discovery(reopened)?.available).toBe(false);
    expect(
      reopened.discoverPluginSources().find((s) => s.contributionId === sourceId),
    ).toBeDefined();
  });

  it('rejects an expired selection without granting plugin authorization', async () => {
    let now = 1_000_000;
    const host = pluginHost();
    const entry = await compose({ host, now: () => now });
    const sourceId = 'demo.data.memory';
    const selected = await entry.service.select(ctx(), { agentInstanceId, sourceId });
    if (selected.status !== 'ok') throw new Error(`select failed: ${selected.status}`);
    now = selected.value.expiresAt;

    const bound = await entry.service.bind(ctx(), {
      agentInstanceId,
      sourceId,
      access: 'read_write',
      defaultWrite: false,
      input: { kind: 'selection', selectionId: selected.value.selectionId },
    });
    expect(bound).toEqual({ status: 'expired' });
    expect(host.state.executions).toBe(0);
    expect(
      entry.discoverPluginSources().find((source) => source.contributionId === sourceId),
    ).toMatchObject({ available: false });
    expect(
      entry.discoverPluginSources().find((source) => source.contributionId === sourceId)
        ?.authorization,
    ).toBeUndefined();
  });

  it('only advertises mapped preview operations and invalidates consent after remapping', async () => {
    const mapping = { get: { tool: 'read_notes', args: { bank: '{bank}' } } };
    const external = {
      endpoint: 'https://test.invalid/mcp',
      bank: 'b',
      mapping,
      connect: fakeMcp(mapping).connect,
    };
    const entry = await compose({ external });
    const sourceId = EXTERNAL_MEMORY_SOURCE_ID;
    const catalog = await entry.service.discover(ctx(), { agentInstanceId });
    if (catalog.status !== 'ok') throw new Error(catalog.status);
    expect(catalog.value.sources.find((s) => s.sourceId === sourceId)?.capabilities).toEqual({
      get: true,
    });
    const selected = await entry.service.select(ctx(), { agentInstanceId, sourceId });
    if (selected.status !== 'ok') throw new Error(selected.status);
    const bound = await entry.service.bind(ctx(), {
      agentInstanceId,
      sourceId,
      access: 'read',
      defaultWrite: false,
      input: { kind: 'selection', selectionId: selected.value.selectionId },
    });
    expect(bound.status).toBe('ok');
    await entry.dispose();
    const next = await compose({
      external: {
        ...external,
        mapping: {
          get: { tool: 'read_other_notes', args: { bank: '{bank}' } },
        },
      },
    });
    expect(await next.service.discover(ctx(), { agentInstanceId })).toMatchObject({
      status: 'ok',
      value: { bindings: [{ state: 'unauthorized' }] },
    });
  });

  it('M15: a same-name reinstall cannot reuse the previous binding', async () => {
    const host = pluginHost('demo.data', 1, 'first-installation');
    const entry = await compose({ host });
    const binding = await bindSelectedFor(entry, agentInstanceId, 'demo.data.memory');
    const target = targetOf(agentInstanceId, binding);
    expect(
      (await entry.service.preview(ctx(), { ...target, operation: 'search', query: 'hello' }))
        .status,
    ).toBe('ok');
    await entry.dispose();

    // Uninstall + reinstall under the same plugin id gets a fresh consent lifetime.
    const reinstalled = pluginHost('demo.data', 1, 'second-installation');
    const next = await compose({ host: reinstalled });
    const reinstalledDiscovery = next
      .discoverPluginSources()
      .find((source) => source.contributionId === 'demo.data.memory');
    expect(reinstalledDiscovery?.authorization).toBeUndefined();
    expect(reinstalledDiscovery?.available).toBe(false);
    expect(
      (
        await next.service.preview(ctx(), {
          ...target,
          operation: 'search',
          query: 'hello',
        })
      ).status,
    ).toBe('unauthorized');
    expect(reinstalled.state.executions).toBe(0);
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
    expect(selected.value.displayName).toBe('Mnemosyne at http://127.0.0.1:9');
    expect(
      discovered.value.sources.find((s) => s.sourceId === EXTERNAL_MEMORY_SOURCE_ID)?.capabilities,
    ).toEqual({ search: true, remember: true });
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
    expect(swapSelected.value.displayName).toBe('Other notes');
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

  // --- M12 (#1650) cross-boundary acceptance -------------------------------
  // Real temporary Markdown/text files, an isolated fake MCP service and the
  // real BYOA runtime, composed exactly as the desktop assembles them.
  // Windows Electron / packaged / live-account runs stay with the user Daily
  // acceptance; nothing here substitutes for those.

  const otherAgentInstanceId = 'personal';

  function ctxFor(
    agent: string,
    conversationId = 'chat-1',
    profile = profileId,
    identity = identityId,
  ): MemoryCallContext & { conversationId: string } {
    return {
      profileId: profile,
      identityId: identity,
      agentInstanceId: agent,
      conversationId,
      signal: new AbortController().signal,
    };
  }

  async function freshBinding(entry: ComposedMemory, agent: string, bindingId: string) {
    const catalog = await entry.service.discover(ctxFor(agent), { agentInstanceId: agent });
    if (catalog.status !== 'ok') throw new Error(`discover failed: ${catalog.status}`);
    const binding = catalog.value.bindings.find((row) => row.bindingId === bindingId);
    if (!binding) throw new Error(`binding ${bindingId} missing for ${agent}`);
    return binding;
  }

  function targetOf(
    agent: string,
    binding: { bindingId: string; bindingVersion: number },
    conversationId = 'chat-1',
  ) {
    return {
      agentInstanceId: agent,
      conversationId,
      bindingId: binding.bindingId,
      bindingVersion: binding.bindingVersion,
    };
  }

  async function bindTextFor(
    entry: ComposedMemory,
    agent: string,
    text: string,
    conversationId = 'chat-1',
  ) {
    const bound = await entry.service.bind(ctxFor(agent, conversationId), {
      agentInstanceId: agent,
      sourceId: TEXT_MEMORY_SOURCE_ID,
      access: 'read_write',
      defaultWrite: false,
      input: { kind: 'text', text },
    });
    if (bound.status !== 'ok') throw new Error(`text bind failed: ${bound.status}`);
    return bound.value;
  }

  async function bindSelectedFor(
    entry: ComposedMemory,
    agent: string,
    sourceId: string,
    conversationId = 'chat-1',
    defaultWrite = false,
  ) {
    const selected = await entry.service.select(ctxFor(agent, conversationId), {
      agentInstanceId: agent,
      sourceId,
    });
    if (selected.status !== 'ok') throw new Error(`select ${sourceId} failed: ${selected.status}`);
    const bound = await entry.service.bind(ctxFor(agent, conversationId), {
      agentInstanceId: agent,
      sourceId,
      access: 'read_write',
      defaultWrite,
      input: { kind: 'selection', selectionId: selected.value.selectionId },
    });
    if (bound.status !== 'ok') throw new Error(`bind ${sourceId} failed: ${bound.status}`);
    return bound.value;
  }

  async function previewFor(
    entry: ComposedMemory,
    agent: string,
    binding: { bindingId: string; bindingVersion: number },
    conversationId = 'chat-1',
    query?: string,
  ) {
    const target = targetOf(agent, binding, conversationId);
    const preview = await entry.service.preview(
      ctxFor(agent, conversationId),
      query === undefined
        ? { ...target, operation: 'get' }
        : { ...target, operation: 'search', query },
    );
    if (preview.status !== 'ok') throw new Error(`preview failed: ${preview.status}`);
    return preview.value;
  }

  async function confirmWrite(
    entry: ComposedMemory,
    agent: string,
    binding: { bindingId: string; bindingVersion: number },
    text: string,
    conversationId = 'chat-1',
  ) {
    const draft = await entry.service.prepare(ctxFor(agent, conversationId), {
      ...targetOf(agent, binding, conversationId),
      text,
    });
    if (draft.status !== 'ok') throw new Error(`prepare failed: ${draft.status}`);
    const confirmed = await entry.service.confirm(ctxFor(agent, conversationId), {
      ...targetOf(agent, binding, conversationId),
      draftId: draft.value.draftId,
    });
    if (confirmed.status !== 'saved') throw new Error(`confirm failed: ${confirmed.status}`);
    return confirmed;
  }

  /** Real runtime store with two connections/conversations and a recording driver. */
  async function makeRuntime(entry: ComposedMemory, agents: string[]) {
    const db = createLocalAgentSqlite();
    const store = new LocalAgentRepository(db);
    const runs: unknown[] = [];
    const scopeByConnection = new Map<string, string>();
    const conversations: { connectionId: string; conversationId: string }[] = [];
    for (const [index, agent] of agents.entries()) {
      const home = path.join(root, `agent-home-${index}`);
      await fs.mkdir(home, { recursive: true });
      const executable = path.join(home, process.platform === 'win32' ? 'agent.exe' : 'agent');
      await fs.writeFile(executable, '', { mode: 0o700 });
      await fs.writeFile(path.join(home, 'auth.json'), '{}');
      const connection = await store.createConnection(identityId, {
        driver: 'codex',
        name: `Fixture ${agent}`,
        executablePath: executable,
        homePath: home,
        enabled: true,
        writeScopes: [],
      });
      const conversation = await store.createConversation(identityId, {
        connectionId: connection.id,
        modelId: 'model',
        name: `Chat ${agent}`,
      });
      scopeByConnection.set(connection.id, agent);
      conversations.push({ connectionId: connection.id, conversationId: conversation.id });
    }
    const runtime = new LocalAgentRuntime({
      store,
      cwd: root,
      memoryTurn: entry.service,
      resolveMemoryScope: async (owner, connectionId) => {
        const agent = scopeByConnection.get(connectionId);
        return owner === identityId && agent ? { profileId, agentInstanceId: agent } : undefined;
      },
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
    return { db, runtime, runs, conversations };
  }

  function receiptOf(events: unknown[]) {
    return (events.at(-1) as { data?: { memoryReceipt?: unknown } }).data?.memoryReceipt;
  }

  it('M12: Markdown, plain text and isolated MCP coexist without migration or cross-reads', async () => {
    const notesFile = path.join(root, '三来源.md');
    const original = '# 笔记\r\n\r\n文件标记甲\r\n';
    await fs.writeFile(notesFile, original, 'utf8');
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
    fake.state.items = ['远端标记丙 external seed'];
    const entry = await compose({
      dialogFile: notesFile,
      external: {
        endpoint: 'http://127.0.0.1:9/mcp',
        bank: 'm12-isolated-bank',
        connect: fake.connect,
        mapping,
      },
    });

    const textBinding = await bindTextFor(entry, agentInstanceId, '纯文本标记乙');
    const fileBinding = await bindSelectedFor(entry, agentInstanceId, FILE_MEMORY_SOURCE_ID);
    const externalBinding = await bindSelectedFor(
      entry,
      agentInstanceId,
      EXTERNAL_MEMORY_SOURCE_ID,
    );
    // Binding alone connects to nothing and rewrites nothing.
    expect(fake.state.connects).toBe(0);
    expect(await fs.readFile(notesFile, 'utf8')).toBe(original);

    const filePreview = await previewFor(
      entry,
      agentInstanceId,
      await freshBinding(entry, agentInstanceId, fileBinding.bindingId),
    );
    expect(filePreview.items.map((item) => item.text).join('\n')).toContain('文件标记甲');
    expect(filePreview.items.map((item) => item.text).join('\n')).not.toContain('纯文本标记乙');
    expect(filePreview.items.map((item) => item.text).join('\n')).not.toContain('远端标记丙');

    const textPreview = await previewFor(
      entry,
      agentInstanceId,
      await freshBinding(entry, agentInstanceId, textBinding.bindingId),
    );
    expect(textPreview.items[0]!.text).toContain('纯文本标记乙');
    expect(textPreview.items[0]!.text).not.toContain('文件标记甲');

    const externalPreview = await previewFor(
      entry,
      agentInstanceId,
      await freshBinding(entry, agentInstanceId, externalBinding.bindingId),
      'chat-1',
      '远端标记丙',
    );
    expect(externalPreview.items.map((item) => item.text).join('\n')).toContain('远端标记丙');
    expect(externalPreview.items.map((item) => item.text).join('\n')).not.toContain('文件标记甲');
    // A query for file content against the external source returns no file data.
    const crossQuery = await previewFor(
      entry,
      agentInstanceId,
      await freshBinding(entry, agentInstanceId, externalBinding.bindingId),
      'chat-1',
      '文件标记甲',
    );
    expect(crossQuery.items).toEqual([]);

    // Confirmed write lands only in the chosen destination.
    await confirmWrite(
      entry,
      agentInstanceId,
      await freshBinding(entry, agentInstanceId, externalBinding.bindingId),
      '只写远端的确认事实 external confirmed',
    );
    expect(fake.state.items.join('\n')).toContain('只写远端的确认事实');
    expect(await fs.readFile(notesFile, 'utf8')).toBe(original);
    const textAfter = await previewFor(
      entry,
      agentInstanceId,
      await freshBinding(entry, agentInstanceId, textBinding.bindingId),
    );
    expect(textAfter.items[0]!.text).not.toContain('只写远端的确认事实');

    // Switch the default write target to the file and write there instead:
    // earlier destinations keep their data, nothing migrates.
    const switched = await entry.service.bind(ctx(), {
      agentInstanceId,
      sourceId: FILE_MEMORY_SOURCE_ID,
      access: 'read_write',
      defaultWrite: true,
      input: {
        kind: 'existing',
        bindingId: fileBinding.bindingId,
        bindingVersion: (await freshBinding(entry, agentInstanceId, fileBinding.bindingId))
          .bindingVersion,
      },
    });
    expect(switched.status).toBe('ok');
    await confirmWrite(
      entry,
      agentInstanceId,
      await freshBinding(entry, agentInstanceId, fileBinding.bindingId),
      '只写文件的确认事实',
    );
    expect(await fs.readFile(notesFile, 'utf8')).toContain('只写文件的确认事实');
    expect(fake.state.items.join('\n')).not.toContain('只写文件的确认事实');
    const catalog = await entry.service.discover(ctx(), { agentInstanceId });
    if (catalog.status !== 'ok') throw new Error('catalog failed');
    const defaults = catalog.value.bindings.filter((binding) => binding.defaultWrite);
    expect(defaults).toHaveLength(1);
    expect(defaults[0]!.sourceId).toBe(FILE_MEMORY_SOURCE_ID);

    // Revoking the external binding blocks reads; remote records stay put.
    const externalFresh = await freshBinding(entry, agentInstanceId, externalBinding.bindingId);
    const revoked = await entry.service.revoke(ctx(), {
      agentInstanceId,
      bindingId: externalFresh.bindingId,
      bindingVersion: externalFresh.bindingVersion,
    });
    expect(revoked.status).toBe('ok');
    const afterRevoke = await entry.service.preview(ctx(), {
      ...targetOf(agentInstanceId, externalFresh),
      operation: 'search',
      query: '远端标记丙',
    });
    expect(afterRevoke.status).toBe('unauthorized');
    expect(fake.state.items.join('\n')).toContain('远端标记丙');
    expect(await fs.readFile(notesFile, 'utf8')).toContain('文件标记甲');
  });

  it('M12: two Agent instances are isolated and switching Agent hands over only the selection', async () => {
    const notesFile = path.join(root, 'agents.md');
    await fs.writeFile(notesFile, '仅工作 Agent 的文件标记\n', 'utf8');
    const entry = await compose({ dialogFile: notesFile });
    const { db, runtime, runs, conversations } = await makeRuntime(entry, [
      agentInstanceId,
      otherAgentInstanceId,
    ]);
    const [workChat, otherChat] = conversations;
    if (!workChat || !otherChat) throw new Error('expected two Agent conversations');

    const fileBinding = await bindSelectedFor(
      entry,
      agentInstanceId,
      FILE_MEMORY_SOURCE_ID,
      workChat.conversationId,
    );
    const textBinding = await bindTextFor(
      entry,
      agentInstanceId,
      '可交接的纯文本标记',
      workChat.conversationId,
    );

    // The other Agent instance sees no bindings and cannot use work's.
    const otherCatalog = await entry.service.discover(
      ctxFor(otherAgentInstanceId, otherChat.conversationId),
      {
        agentInstanceId: otherAgentInstanceId,
      },
    );
    if (otherCatalog.status !== 'ok') throw new Error('other discover failed');
    expect(otherCatalog.value.bindings).toEqual([]);
    const stolenPreview = await entry.service.preview(
      ctxFor(otherAgentInstanceId, otherChat.conversationId),
      {
        ...targetOf(otherAgentInstanceId, fileBinding, otherChat.conversationId),
        operation: 'get',
      },
    );
    expect(stolenPreview.status).toBe('unauthorized');
    const stolenPrepare = await entry.service.prepare(
      ctxFor(otherAgentInstanceId, otherChat.conversationId),
      {
        ...targetOf(otherAgentInstanceId, fileBinding, otherChat.conversationId),
        text: '越权写入',
      },
    );
    expect(stolenPrepare.status).toBe('unauthorized');
    expect(await fs.readFile(notesFile, 'utf8')).toBe('仅工作 Agent 的文件标记\n');

    // Work previews both sources; its refs are pinned to work + its chat.
    const filePreview = await previewFor(
      entry,
      agentInstanceId,
      await freshBinding(entry, agentInstanceId, fileBinding.bindingId),
      workChat.conversationId,
    );
    const textPreview = await previewFor(
      entry,
      agentInstanceId,
      await freshBinding(entry, agentInstanceId, textBinding.bindingId),
      workChat.conversationId,
    );

    // Delivering work's refs in the other Agent's conversation is blocked
    // wholesale: the driver never runs and the receipt accounts per item.
    const blockedEvents = await Array.fromAsync(
      runtime.dispatchMessage({
        identityId,
        conversationId: otherChat.conversationId,
        content: '借用别人的记忆',
        memoryRefs: [filePreview.items[0]!.ref, textPreview.items[0]!.ref],
      }),
    );
    expect(runs).toHaveLength(0);
    expect(receiptOf(blockedEvents)).toEqual({
      status: 'not_delivered',
      items: [
        { status: 'omitted', reason: 'unauthorized' },
        { status: 'omitted', reason: 'unauthorized' },
      ],
    });

    // Explicit handover: the other Agent binds the text source itself,
    // previews, and only the selected item reaches its driver payload.
    const otherTextBinding = await bindTextFor(
      entry,
      otherAgentInstanceId,
      '可交接的纯文本标记',
      otherChat.conversationId,
    );
    const otherPreview = await previewFor(
      entry,
      otherAgentInstanceId,
      await freshBinding(entry, otherAgentInstanceId, otherTextBinding.bindingId),
      otherChat.conversationId,
    );
    const events = await Array.fromAsync(
      runtime.dispatchMessage({
        identityId,
        conversationId: otherChat.conversationId,
        content: '只用选中的',
        memoryRefs: [otherPreview.items[0]!.ref],
      }),
    );
    expect(runs).toHaveLength(1);
    expect(JSON.stringify(runs[0])).toContain('可交接的纯文本标记');
    expect(JSON.stringify(runs[0])).not.toContain('仅工作 Agent 的文件标记');
    expect(receiptOf(events)).toEqual({
      status: 'delivered',
      items: [{ status: 'delivered', sourceId: TEXT_MEMORY_SOURCE_ID, truncated: false }],
    });

    await runtime.dispose();
    db.close();
  });

  it('M12: revocation blocks preview, delivery and writes; delivered content stays delivered', async () => {
    const notesFile = path.join(root, 'revoke.md');
    await fs.writeFile(notesFile, '撤权前已交付的标记\n', 'utf8');
    const entry = await compose({ dialogFile: notesFile });
    const { db, runtime, runs, conversations } = await makeRuntime(entry, [agentInstanceId]);
    const chat = conversations[0]!.conversationId;

    const binding = await bindSelectedFor(entry, agentInstanceId, FILE_MEMORY_SOURCE_ID, chat);
    const firstPreview = await previewFor(
      entry,
      agentInstanceId,
      await freshBinding(entry, agentInstanceId, binding.bindingId),
      chat,
    );
    const deliveredEvents = await Array.fromAsync(
      runtime.dispatchMessage({
        identityId,
        conversationId: chat,
        content: '先交付一次',
        memoryRefs: [firstPreview.items[0]!.ref],
      }),
    );
    expect(runs).toHaveLength(1);
    expect(receiptOf(deliveredEvents)).toMatchObject({ status: 'delivered' });

    // A second preview and a prepared draft exist when consent is revoked.
    const secondPreview = await previewFor(
      entry,
      agentInstanceId,
      await freshBinding(entry, agentInstanceId, binding.bindingId),
      chat,
    );
    const draft = await entry.service.prepare(ctxFor(agentInstanceId, chat), {
      ...targetOf(
        agentInstanceId,
        await freshBinding(entry, agentInstanceId, binding.bindingId),
        chat,
      ),
      text: '撤权后不得落盘',
    });
    if (draft.status !== 'ok') throw new Error(`prepare failed: ${draft.status}`);

    const fresh = await freshBinding(entry, agentInstanceId, binding.bindingId);
    const revoked = await entry.service.revoke(ctxFor(agentInstanceId, chat), {
      agentInstanceId,
      bindingId: fresh.bindingId,
      bindingVersion: fresh.bindingVersion,
    });
    expect(revoked.status).toBe('ok');

    const previewAfter = await entry.service.preview(ctxFor(agentInstanceId, chat), {
      ...targetOf(agentInstanceId, fresh, chat),
      operation: 'get',
    });
    expect(previewAfter.status).toBe('unauthorized');
    const prepareAfter = await entry.service.prepare(ctxFor(agentInstanceId, chat), {
      ...targetOf(agentInstanceId, fresh, chat),
      text: '撤权后不得准备',
    });
    expect(prepareAfter.status).toBe('unauthorized');
    const confirmAfter = await entry.service.confirm(ctxFor(agentInstanceId, chat), {
      ...targetOf(agentInstanceId, fresh, chat),
      draftId: draft.value.draftId,
    });
    expect(confirmAfter.status).toBe('unauthorized');
    expect(await fs.readFile(notesFile, 'utf8')).toBe('撤权前已交付的标记\n');

    // The pre-revocation preview ref no longer delivers; driver not called.
    const blockedEvents = await Array.fromAsync(
      runtime.dispatchMessage({
        identityId,
        conversationId: chat,
        content: '撤权后再发',
        memoryRefs: [secondPreview.items[0]!.ref],
      }),
    );
    expect(runs).toHaveLength(1);
    // Revocation invalidates the pinned preview itself, so the receipt
    // reports it expired rather than delivering or substituting content.
    expect(receiptOf(blockedEvents)).toEqual({
      status: 'not_delivered',
      items: [{ status: 'omitted', reason: 'expired' }],
    });

    // Already-delivered history is not rewritten: its receipt remains, and
    // the body itself was never persisted into history.
    const history = await runtime.listMessages({ identityId, conversationId: chat });
    const receipts = history.messages
      .map((message) => message.memoryReceipt)
      .filter((receipt) => receipt !== undefined);
    expect(receipts).toContainEqual(receiptOf(deliveredEvents));
    expect(JSON.stringify(history.messages)).not.toContain('撤权前已交付的标记');

    // Plain legacy chat keeps working after revocation, with no receipt.
    const legacyEvents = await Array.fromAsync(
      runtime.dispatchMessage({ identityId, conversationId: chat, content: '普通聊天照常' }),
    );
    expect(runs).toHaveLength(2);
    expect(receiptOf(legacyEvents)).toBeUndefined();

    await runtime.dispose();
    db.close();
  });

  it('M12: receipt reconciles per item when one of two selections is revoked', async () => {
    const notesFile = path.join(root, 'receipt.md');
    await fs.writeFile(notesFile, '回执文件标记\n', 'utf8');
    const entry = await compose({ dialogFile: notesFile });
    const { db, runtime, runs, conversations } = await makeRuntime(entry, [agentInstanceId]);
    const chat = conversations[0]!.conversationId;

    const fileBinding = await bindSelectedFor(entry, agentInstanceId, FILE_MEMORY_SOURCE_ID, chat);
    const textBinding = await bindTextFor(entry, agentInstanceId, '回执文本标记', chat);
    const filePreview = await previewFor(
      entry,
      agentInstanceId,
      await freshBinding(entry, agentInstanceId, fileBinding.bindingId),
      chat,
    );
    const textPreview = await previewFor(
      entry,
      agentInstanceId,
      await freshBinding(entry, agentInstanceId, textBinding.bindingId),
      chat,
    );

    const textFresh = await freshBinding(entry, agentInstanceId, textBinding.bindingId);
    const revoked = await entry.service.revoke(ctxFor(agentInstanceId, chat), {
      agentInstanceId,
      bindingId: textFresh.bindingId,
      bindingVersion: textFresh.bindingVersion,
    });
    expect(revoked.status).toBe('ok');

    // No implicit consent to proceed with a partially stale selection: the
    // whole turn is blocked, nothing reaches the driver, and the receipt
    // accounts for both selections in order.
    const events = await Array.fromAsync(
      runtime.dispatchMessage({
        identityId,
        conversationId: chat,
        content: '两项一起发',
        memoryRefs: [filePreview.items[0]!.ref, textPreview.items[0]!.ref],
      }),
    );
    expect(runs).toHaveLength(0);
    const receipt = receiptOf(events) as {
      status: string;
      items: { status: string; reason?: string }[];
    };
    expect(receipt.status).toBe('not_delivered');
    expect(receipt.items).toHaveLength(2);
    expect(receipt.items[1]).toEqual({ status: 'omitted', reason: 'expired' });
    expect(receipt.items[0]!.status).toBe('omitted');

    const history = await runtime.listMessages({ identityId, conversationId: chat });
    expect(history.messages.at(-1)?.memoryReceipt).toEqual(receipt);
    expect(JSON.stringify(history.messages)).not.toContain('回执文件标记');
    expect(JSON.stringify(history.messages)).not.toContain('回执文本标记');

    await runtime.dispose();
    db.close();
  });

  it('M12: Profile switch isolates bindings and legacy plugins stay out of the catalog', async () => {
    const notesFile = path.join(root, 'profiles.md');
    await fs.writeFile(notesFile, 'Profile 甲的标记\n', 'utf8');
    const host = emptyPluginHost();
    const legacyManifest = PluginManifestSchema.parse({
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
      manifest: legacyManifest,
      repository: 'https://github.com/legacy/notes',
      codeDirectory: '/tmp/legacy.notes',
      state: 'enabled',
      generation: 1,
    });
    const entry = await compose({ dialogFile: notesFile, host });
    const binding = await bindSelectedFor(entry, agentInstanceId, FILE_MEMORY_SOURCE_ID);
    expect(entry.discoverPluginSources()).toEqual([]);

    const otherStorage = path.join(root, 'profile-b-storage');
    await fs.mkdir(otherStorage, { recursive: true });
    const other = await compose({
      dialogFile: notesFile,
      storage: otherStorage,
      profile: 'p_bbbbbbbbbbbbbbbbbbbbbbbb',
      identity: 'owner-b',
    });
    const otherCtx = ctxFor(agentInstanceId, 'chat-1', 'p_bbbbbbbbbbbbbbbbbbbbbbbb', 'owner-b');
    const otherCatalog = await other.service.discover(otherCtx, { agentInstanceId });
    if (otherCatalog.status !== 'ok') throw new Error('other profile discover failed');
    expect(otherCatalog.value.bindings).toEqual([]);
    const crossPreview = await other.service.preview(otherCtx, {
      ...targetOf(agentInstanceId, binding),
      operation: 'get',
    });
    expect(crossPreview.status).toBe('unauthorized');

    // Presenting the wrong Profile identity to the owning composition is
    // rejected even with a valid binding id and version.
    const forged = await entry.service.preview(
      ctxFor(agentInstanceId, 'chat-1', 'p_bbbbbbbbbbbbbbbbbbbbbbbb', 'owner-b'),
      {
        ...targetOf(agentInstanceId, await freshBinding(entry, agentInstanceId, binding.bindingId)),
        operation: 'get',
      },
    );
    expect(forged.status).toBe('unauthorized');

    // The owning Profile is unaffected by the other Profile's attempts.
    const ownPreview = await previewFor(
      entry,
      agentInstanceId,
      await freshBinding(entry, agentInstanceId, binding.bindingId),
    );
    expect(ownPreview.items[0]!.text).toContain('Profile 甲的标记');
  });

  describe('M19 (#1673) settings-driven external services', () => {
    const secondServiceId = 'external.other';
    const mainMapping: McpMemoryMapping = {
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
    const secondMapping: McpMemoryMapping = {
      search: { tool: 'notes_find', args: { q: '{query}', ns: '{bank}' } },
      get: { tool: 'notes_get', args: { id: '{itemId}', ns: '{bank}' } },
      remember: { tool: 'notes_add', args: { body: '{text}', ns: '{bank}' } },
    };
    function service(
      configId: string,
      end: ReturnType<typeof fakeMcp>,
      mapping: McpMemoryMapping,
      options: {
        serviceId?: string;
        endpoint?: string;
        bank?: string;
        displayName?: string;
      } = {},
    ): ExternalMemorySourceConfig {
      const serviceId = options.serviceId ?? EXTERNAL_MEMORY_SOURCE_ID;
      return {
        configId,
        serviceId,
        sourceId: memoryServiceSourceId(serviceId, configId),
        revision: 1,
        endpoint: options.endpoint ?? 'http://127.0.0.1:9/mcp',
        bank: options.bank ?? 'isolated-bank',
        displayName: options.displayName ?? 'Isolated service',
        toolMap: mapping,
        connect: end.connect,
      };
    }

    it('adds, rebinds, edits, switches default write, unbinds and removes two isolated destinations', async () => {
      const idA = '11111111-1111-4111-8111-111111111111';
      const idB = '22222222-2222-4222-8222-222222222222';
      const endA = fakeMcp(mainMapping);
      const endB = fakeMcp(secondMapping);
      endA.state.items = ['alpha memory seed'];
      endB.state.items = ['beta memory seed'];
      const entry = await compose({ externalServices: [] });

      // Before any service is configured there is no external source at all.
      const before = await entry.service.discover(ctx(), { agentInstanceId });
      if (before.status !== 'ok') throw new Error('discover failed');
      expect(before.value.sources.some((s) => s.kind === 'external')).toBe(false);
      expect(endA.state.connects).toBe(0);
      expect(endB.state.connects).toBe(0);

      // Add both services through the composition reconfigure seam.
      await entry.refreshExternalServices([
        service(idA, endA, mainMapping, {
          endpoint: 'http://127.0.0.1:11/mcp',
          bank: 'bank-a',
          displayName: 'Service A',
        }),
        service(idB, endB, secondMapping, {
          serviceId: secondServiceId,
          endpoint: 'http://127.0.0.1:12/mcp',
          bank: 'bank-b',
          displayName: 'Service B',
        }),
      ]);
      const added = await entry.service.discover(ctx(), { agentInstanceId });
      if (added.status !== 'ok') throw new Error('discover failed');
      const sourceA = memoryServiceSourceId(EXTERNAL_MEMORY_SOURCE_ID, idA);
      const sourceB = memoryServiceSourceId(secondServiceId, idB);
      expect(
        added.value.sources
          .filter((s) => s.kind === 'external')
          .map((s) => s.sourceId)
          .sort(),
      ).toEqual([sourceA, sourceB].sort());
      // Adding a service still connects to nothing until an authorized read.
      expect(endA.state.connects).toBe(0);
      expect(endB.state.connects).toBe(0);

      // Bind the first destination, then a second destination as default write:
      // the first loses default-write status instead of silently duplicating it.
      const bindA = await bindSelectedFor(entry, agentInstanceId, sourceA);
      const bindB = await bindSelectedFor(entry, agentInstanceId, sourceB, 'chat-1', true);
      let catalog = await entry.service.discover(ctx(), { agentInstanceId });
      if (catalog.status !== 'ok') throw new Error('discover failed');
      const externalBindings = catalog.value.bindings.filter((b) =>
        b.sourceId.startsWith('external.'),
      );
      expect(externalBindings.filter((b) => b.defaultWrite)).toHaveLength(1);
      expect(externalBindings.find((b) => b.sourceId === sourceB)?.defaultWrite).toBe(true);
      expect(externalBindings.find((b) => b.sourceId === sourceA)?.defaultWrite).toBe(false);
      // A read on one destination never contacts nor reads the other.
      const previewA = await previewFor(
        entry,
        agentInstanceId,
        await freshBinding(entry, agentInstanceId, bindA.bindingId),
        'chat-1',
        'alpha',
      );
      expect(previewA.items.map((i) => i.text).join('\n')).toContain('alpha memory seed');
      expect(previewA.items.map((i) => i.text).join('\n')).not.toContain('beta memory seed');
      expect(endB.state.connects).toBe(0);
      const previewB = await previewFor(
        entry,
        agentInstanceId,
        await freshBinding(entry, agentInstanceId, bindB.bindingId),
        'chat-1',
        'beta',
      );
      expect(previewB.items.map((i) => i.text).join('\n')).toContain('beta memory seed');
      expect(endB.state.connects).toBe(1);

      // Edit destination A's endpoint/bank: its grant rotates, so the old binding
      // becomes unauthorized and the old connection is invalidated; B is untouched.
      await entry.refreshExternalServices([
        service(idA, endA, mainMapping, {
          endpoint: 'http://127.0.0.1:21/mcp',
          bank: 'bank-a2',
          displayName: 'Service A',
        }),
        service(idB, endB, secondMapping, {
          serviceId: secondServiceId,
          endpoint: 'http://127.0.0.1:12/mcp',
          bank: 'bank-b',
          displayName: 'Service B',
        }),
      ]);
      catalog = await entry.service.discover(ctx(), { agentInstanceId });
      if (catalog.status !== 'ok') throw new Error('discover failed');
      const afterEdit = catalog.value.bindings.find((b) => b.sourceId === sourceA);
      expect(afterEdit?.state).toBe('unauthorized');
      const stalePreview = await entry.service.preview(ctx(), {
        ...targetOf(agentInstanceId, await freshBinding(entry, agentInstanceId, bindA.bindingId)),
        operation: 'search',
        query: 'alpha',
      });
      expect(stalePreview.status).toBe('unauthorized');
      // B keeps working across A's change.
      const previewBAfterEdit = await previewFor(
        entry,
        agentInstanceId,
        await freshBinding(entry, agentInstanceId, bindB.bindingId),
        'chat-1',
        'beta',
      );
      expect(previewBAfterEdit.items.map((i) => i.text).join('\n')).toContain('beta memory seed');

      // Removing A drops the source; its old binding reports unavailable and no
      // remote content is deleted or migrated.
      await entry.refreshExternalServices([
        service(idB, endB, secondMapping, {
          serviceId: secondServiceId,
          endpoint: 'http://127.0.0.1:12/mcp',
          bank: 'bank-b',
          displayName: 'Service B',
        }),
      ]);
      catalog = await entry.service.discover(ctx(), { agentInstanceId });
      if (catalog.status !== 'ok') throw new Error('discover failed');
      expect(catalog.value.sources.some((s) => s.sourceId === sourceA)).toBe(false);
      expect(catalog.value.bindings.find((b) => b.sourceId === sourceA)?.state).toBe('unavailable');

      // Unbinding B via revoke leaves remote content intact and stops cross-agent sharing.
      const revoked = await entry.service.revoke(ctx(), {
        agentInstanceId,
        bindingId: bindB.bindingId,
        bindingVersion: (await freshBinding(entry, agentInstanceId, bindB.bindingId))
          .bindingVersion,
      });
      expect(revoked.status).toBe('ok');
      expect(endB.state.items).toContain('beta memory seed');
      const otherAgent = await entry.service.discover(ctxFor(otherAgentInstanceId), {
        agentInstanceId: otherAgentInstanceId,
      });
      if (otherAgent.status !== 'ok') throw new Error('discover failed');
      expect(otherAgent.value.bindings).toEqual([]);
      await entry.dispose();
    });

    it('M20 (#1674): drives the second service through the same path when the registry provides the provider', async () => {
      const idA = '44444444-4444-4444-8444-444444444444';
      const idB = '55555555-5555-4555-8555-555555555555';
      // The second service speaks its own vocabulary: different tool names,
      // different argument names and a different write receipt.
      const hindsightMapping: McpMemoryMapping = {
        search: { tool: 'recall', args: { query: '{query}', bank_id: '{bank}' } },
        remember: {
          tool: 'sync_retain',
          args: { content: '{text}', bank_id: '{bank}', context: 'memoflow' },
        },
      };
      const endA = fakeMcp(mainMapping);
      const endB = fakeMcp(hindsightMapping, {
        receipt: { status: 'completed', memory_ids: ['memory-1'] },
      });
      const entry = await compose({ externalServices: [] });

      await entry.refreshExternalServices([
        {
          configId: idA,
          serviceId: EXTERNAL_MEMORY_SOURCE_ID,
          sourceId: memoryServiceSourceId(EXTERNAL_MEMORY_SOURCE_ID, idA),
          revision: 1,
          endpoint: 'http://127.0.0.1:41/mcp',
          bank: 'bank-a',
          displayName: 'Service A',
          toolMap: mainMapping,
          connect: endA.connect,
        },
        {
          configId: idB,
          serviceId: 'external.hindsight',
          sourceId: memoryServiceSourceId('external.hindsight', idB),
          revision: 1,
          endpoint: 'http://127.0.0.1:42/mcp',
          bank: 'bank-b',
          displayName: 'Service B',
          toolMap: hindsightMapping,
          // The shipped registry hands over the provider; the composition does
          // not know which service it is.
          createProvider: (options) =>
            createMcpMemoryProvider({
              mapping: options.mapping,
              bank: options.bank,
              authorized: options.authorized,
              receiptAdapter: HINDSIGHT_RECEIPT_ADAPTER,
              connect: endB.connect,
            }),
        },
      ]);

      const sourceA = memoryServiceSourceId(EXTERNAL_MEMORY_SOURCE_ID, idA);
      const sourceB = memoryServiceSourceId('external.hindsight', idB);
      const bindA = await bindSelectedFor(entry, agentInstanceId, sourceA);
      const bindB = await bindSelectedFor(entry, agentInstanceId, sourceB, 'chat-1', true);

      // Both services are reachable through the same preview path; the second
      // one uses its own tool names.
      const previewA = await previewFor(
        entry,
        agentInstanceId,
        await freshBinding(entry, agentInstanceId, bindA.bindingId),
        'chat-1',
        'external seed',
      );
      expect(previewA.items.map((item) => item.text).join('\n')).toContain('external seed');
      const previewB = await previewFor(
        entry,
        agentInstanceId,
        await freshBinding(entry, agentInstanceId, bindB.bindingId),
        'chat-1',
        'external seed',
      );
      expect(previewB.items.map((item) => item.text).join('\n')).toContain('external seed');
      expect(endB.state.calls).toContain('recall');

      // The confirmed write goes to the destination that holds default write —
      // the second service — and only there.
      const before = endA.state.items.length;
      await confirmWrite(
        entry,
        agentInstanceId,
        await freshBinding(entry, agentInstanceId, bindB.bindingId),
        'A memory that only the second service stores',
      );
      expect(endB.state.calls).toContain('sync_retain');
      expect(endB.state.items).toContain('A memory that only the second service stores');
      expect(endA.state.items).toHaveLength(before);
      expect(endA.state.calls).not.toContain('mnemosyne_remember');
      await entry.dispose();
    });

    it('deduplicates a legacy env service against a settings service with the same destination', async () => {
      const mapping = mainMapping;
      const legacy = fakeMcp(mapping);
      const settingsEnd = fakeMcp(mapping);
      const entry = await compose({
        external: {
          endpoint: 'http://127.0.0.1:31/mcp',
          bank: 'shared-bank',
          connect: legacy.connect,
          mapping,
        },
        externalServices: [
          {
            configId: '33333333-3333-4333-8333-333333333333',
            serviceId: EXTERNAL_MEMORY_SOURCE_ID,
            revision: 1,
            endpoint: 'http://127.0.0.1:31/mcp',
            bank: 'shared-bank',
            displayName: 'Settings service',
            toolMap: mapping,
            connect: settingsEnd.connect,
          },
        ],
      });
      const catalog = await entry.service.discover(ctx(), { agentInstanceId });
      if (catalog.status !== 'ok') throw new Error('discover failed');
      // One external source for the same destination: the settings entry wins.
      const external = catalog.value.sources.filter((s) => s.kind === 'external');
      expect(external).toHaveLength(1);
      expect(external[0]!.displayName).toBe('Settings service');
      await entry.dispose();
    });
  });

  describe('M19 (#1673) settings page → IPC → composition → MCP probe', () => {
    const mcpServers: Array<{ close(): Promise<void> }> = [];
    afterEach(async () => {
      for (const instance of mcpServers.splice(0)) {
        await instance.close();
      }
    });

    async function startFakeMnemosyne(tools: string[], items: string[]) {
      const calls: string[] = [];
      const instance = createServer((request, response) => {
        let body = '';
        request.on('data', (chunk) => (body += chunk));
        request.on('end', () => {
          const message = JSON.parse(body || '{}') as {
            id?: number;
            method?: string;
            params?: {
              name?: string;
              arguments?: Record<string, unknown>;
              protocolVersion?: string;
            };
          };
          const reply = (result: unknown) => {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
          };
          if (message.method === 'initialize') {
            reply({
              protocolVersion: message.params?.protocolVersion ?? '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'fake-mnemosyne', version: '0.0.1' },
            });
          } else if (message.method === 'notifications/initialized') {
            response.writeHead(202).end();
          } else if (message.method === 'tools/list') {
            reply({
              tools: tools.map((name) => ({
                name,
                inputSchema: { type: 'object', properties: {} },
              })),
            });
          } else if (message.method === 'tools/call') {
            calls.push(String(message.params?.name));
            const args = message.params?.arguments ?? {};
            if (message.params?.name === 'mnemosyne_recall') {
              const query = String(args.query ?? '').toLowerCase();
              reply({
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      results: items
                        .filter((text) => text.toLowerCase().includes(query))
                        .map((content, index) => ({ id: `m-${index + 1}`, content })),
                    }),
                  },
                ],
              });
            } else if (message.params?.name === 'mnemosyne_get') {
              reply({
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      found: true,
                      memory: { id: 'm-1', content: items[0] ?? '' },
                    }),
                  },
                ],
              });
            } else {
              reply({ content: [{ type: 'text', text: JSON.stringify({ id: 'm-new' }) }] });
            }
          } else {
            response.writeHead(400, { 'content-type': 'application/json' });
            response.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: message.id ?? null,
                error: { code: -32601, message: 'method not found' },
              }),
            );
          }
        });
      });
      mcpServers.push({
        close: () => new Promise<void>((resolve) => instance.close(() => resolve())),
      });
      await new Promise<void>((resolve) => instance.listen(0, '127.0.0.1', resolve));
      const endpoint = `http://127.0.0.1:${(instance.address() as AddressInfo).port}/mcp`;
      return { endpoint, calls };
    }

    it('verifies two isolated destinations, binds, switches default write, unbinds and removes through the real IPC chain', async () => {
      const serviceA = await startFakeMnemosyne(
        ['mnemosyne_recall', 'mnemosyne_get', 'mnemosyne_remember'],
        ['alpha memory seed'],
      );
      const serviceB = await startFakeMnemosyne(
        ['mnemosyne_recall', 'mnemosyne_get', 'mnemosyne_remember'],
        ['beta memory seed'],
      );
      const entry = await compose({ externalServices: [] });
      const store = new DesktopMemoryServiceStore(storageDir);
      const credentials = new DesktopMemoryCredentialStore(storageDir);
      const owner = { profileId, identityId };
      const settingsService = createMemoryServiceSettingsService({
        store,
        credentials,
        memory: createMemoryServiceBindingPort({
          memory: entry.service,
          listConfigs: () => store.list(owner),
          profileId,
          identityId,
          isActive: () => true,
        }),
      });
      const refresh = async () => {
        const configs = await store.list(owner);
        await entry.refreshExternalServices(
          configs.map((config) => ({
            configId: config.configId,
            serviceId: config.serviceId,
            sourceId: memoryServiceSourceId(config.serviceId, config.configId),
            revision: config.revision,
            endpoint: config.endpoint,
            bank: config.bank,
            displayName: config.displayName,
            toolMap: config.toolMap as ExternalMemorySourceConfig['toolMap'],
            resolveCredential: () => credentials.resolve(owner, config.configId),
          })),
        );
      };

      // Capture the real electron handlers installed by the AI module.
      const handlers = new Map<string, (...args: unknown[]) => unknown>();
      const { ipcMain } = await import('electron');
      const ipcMainMutable = ipcMain as unknown as {
        handle: (channel: string, handler: (...args: unknown[]) => unknown) => void;
        removeHandler: (channel: string) => void;
      };
      const originalHandle = ipcMainMutable.handle;
      const originalRemove = ipcMainMutable.removeHandler;
      ipcMainMutable.handle = (channel, handler) => handlers.set(channel, handler);
      ipcMainMutable.removeHandler = (channel) => handlers.delete(channel);
      const fakeInstance = { start: vi.fn(async () => {}), dispose: vi.fn(async () => {}) };
      const moduleDef = createAIElectronModule({
        instance: fakeInstance as never,
        memory: {
          service: entry.service,
          profileId: () => profileId,
          services: { port: settingsService, profileId: () => profileId },
        },
      });
      const context = {
        auth: { requireRequestContext: vi.fn(async () => ({ identityId })) },
      } as unknown as IElectronModuleContext;
      await moduleDef.register(context);
      const sender = {
        id: 7,
        isDestroyed: () => false,
        send: vi.fn(),
        once: vi.fn(),
        removeListener: vi.fn(),
      };
      const ipc = {
        invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
          const handler = handlers.get(channel);
          if (!handler) throw new Error(`no handler: ${channel}`);
          return await handler({ sender }, ...args);
        }),
      } as unknown as IResultIpcClient;
      const client = createMemoryIpcClient(ipc);
      try {
        // 1. Fresh Profile: no service configured and no network request on open.
        const listed = await client.serviceSettings.list({});
        expect(listed).toMatchObject({ status: 'ok', value: { services: [] } });
        if (listed.status !== 'ok') throw new Error('list failed');
        expect(listed.value.descriptions.map((d) => d.serviceId)).toContain(
          EXTERNAL_MEMORY_SOURCE_ID,
        );
        expect(serviceA.calls).toEqual([]);
        expect(serviceB.calls).toEqual([]);

        // 2. Save two isolated destinations (same template, different banks).
        const savedA = await client.serviceSettings.save({
          draft: {
            serviceId: EXTERNAL_MEMORY_SOURCE_ID,
            displayName: 'Alpha',
            endpoint: serviceA.endpoint,
            bank: 'bank-a',
            credential: 'alpha-token',
          },
        });
        const savedB = await client.serviceSettings.save({
          draft: {
            serviceId: EXTERNAL_MEMORY_SOURCE_ID,
            displayName: 'Beta',
            endpoint: serviceB.endpoint,
            bank: 'bank-b',
            credential: 'beta-token',
          },
        });
        if (savedA.status !== 'ok' || savedB.status !== 'ok') throw new Error('save failed');
        expect(savedA.value.configId).not.toBe(savedB.value.configId);
        expect(savedA.value.credentialConfigured).toBe(true);
        expect(JSON.stringify([savedA, savedB])).not.toContain('alpha-token');
        await refresh();

        // 3. Verify both: handshake + tools/list only, never a memory call.
        for (const [saved, bank] of [
          [savedA, 'bank-a'],
          [savedB, 'bank-b'],
        ] as const) {
          const probe = await client.serviceSettings.probe({
            serviceId: EXTERNAL_MEMORY_SOURCE_ID,
            endpoint: saved.value.endpoint,
            bank,
            configId: saved.value.configId,
          });
          expect(probe).toMatchObject({
            status: 'ok',
            value: { status: 'ok', capabilities: { search: true, get: true, remember: true } },
          });
        }
        expect(serviceA.calls).toEqual([]);
        expect(serviceB.calls).toEqual([]);

        // 4. Bind A, then B as default write: exactly one default write.
        const boundA = await client.serviceSettings.bind({
          agentInstanceId,
          configId: savedA.value.configId,
          access: 'read_write',
          defaultWrite: false,
        });
        const boundB = await client.serviceSettings.bind({
          agentInstanceId,
          configId: savedB.value.configId,
          access: 'read_write',
          defaultWrite: true,
        });
        expect(boundA).toMatchObject({ status: 'ok', value: { state: 'active' } });
        expect(boundB).toMatchObject({
          status: 'ok',
          value: { state: 'active', defaultWrite: true },
        });
        const discovered = await entry.service.discover(ctx(), { agentInstanceId });
        if (discovered.status !== 'ok') throw new Error('discover failed');
        const sourceA = memoryServiceSourceId(EXTERNAL_MEMORY_SOURCE_ID, savedA.value.configId);
        const sourceB = memoryServiceSourceId(EXTERNAL_MEMORY_SOURCE_ID, savedB.value.configId);
        const bindingA = discovered.value.bindings.find((b) => b.sourceId === sourceA);
        const bindingB = discovered.value.bindings.find((b) => b.sourceId === sourceB);
        expect(bindingA?.state).toBe('active');
        expect(bindingB?.defaultWrite).toBe(true);
        expect(bindingA?.defaultWrite).toBe(false);
        const previewA = await previewFor(
          entry,
          agentInstanceId,
          await freshBinding(entry, agentInstanceId, bindingA!.bindingId),
          'chat-1',
          'alpha',
        );
        expect(previewA.items.map((i) => i.text).join('\n')).toContain('alpha memory seed');
        expect(previewA.items.map((i) => i.text).join('\n')).not.toContain('beta memory seed');

        // 5. Unbind A: Agent can no longer read it, remote data stays put.
        const unbound = await client.serviceSettings.unbind({
          agentInstanceId,
          configId: savedA.value.configId,
        });
        expect(unbound).toEqual({ status: 'ok', value: null });
        const afterUnbind = await entry.service.preview(ctx(), {
          ...targetOf(agentInstanceId, bindingA!),
          operation: 'search',
          query: 'alpha',
        });
        expect(afterUnbind.status).toBe('unauthorized');

        // 6. Remove B's config: its source disappears; its binding reports unavailable.
        const removed = await client.serviceSettings.remove({ configId: savedB.value.configId });
        expect(removed).toEqual({ status: 'ok', value: null });
        await refresh();
        const finalCatalog = await entry.service.discover(ctx(), { agentInstanceId });
        if (finalCatalog.status !== 'ok') throw new Error('discover failed');
        expect(
          finalCatalog.value.sources.filter((s) => s.kind === 'external').map((s) => s.sourceId),
        ).toEqual([sourceA]);
        expect(finalCatalog.value.bindings.find((b) => b.sourceId === sourceB)?.state).toBe(
          'unavailable',
        );
        expect(serviceB.calls).toEqual([]);
        // 7. Remove A's config too: no external source remains.
        const removedA = await client.serviceSettings.remove({ configId: savedA.value.configId });
        expect(removedA).toEqual({ status: 'ok', value: null });
        await refresh();
        const emptyCatalog = await entry.service.discover(ctx(), { agentInstanceId });
        if (emptyCatalog.status !== 'ok') throw new Error('discover failed');
        expect(emptyCatalog.value.sources.some((s) => s.kind === 'external')).toBe(false);
      } finally {
        await moduleDef.destroy?.();
        ipcMainMutable.handle = originalHandle;
        ipcMainMutable.removeHandler = originalRemove;
      }
    });
  });
});
