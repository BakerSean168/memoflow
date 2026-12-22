import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { MarkdownContextService } from '@memoflow/ai';
import { NotificationChannelType } from '@memoflow/notification-contracts';
import type { NotificationRequestedOutboxInput } from '@memoflow/notification-contracts';
import {
  PLUGIN_UI_PROTOCOL_VERSION,
  PluginManifestSchema,
  type PluginManifest,
} from '@memoflow/plugin-contracts';
import {
  RelationService,
  subjectStorageId,
  type AddRelationInput,
  type RelationDTO,
  type RelationRepository,
  type RelationType,
  type SubjectRef,
} from '@memoflow/relation';
import { LocalVaultRuntime } from '@memoflow/repository/electron';
import { LocalVaultKnowledgeDocumentRefResolver } from '../modules/relation/local-vault-knowledge-document-ref.resolver';
import { PluginRegistry, type PluginInstallation } from './plugin-registry';
import { PluginLocalToolProviderRegistry } from './plugin-local-tool-provider';
import { PluginToolRegistry, type PluginTool } from './plugin-tool-registry';
import { DesktopPluginHost } from './plugin-host';
import { composePlugins } from '../runtime/compose-plugins';
import { PluginSelectionStore } from './plugin-selection-store';

function manifest(overrides: Partial<Record<string, unknown>> = {}): PluginManifest {
  return PluginManifestSchema.parse({
    manifestVersion: 1,
    id: 'demo.body',
    version: '1.0.0',
    publisher: { id: 'demo' },
    engines: { memoflowPluginApi: '^1.0.0' },
    platforms: ['desktop'],
    artifacts: ['ui/index.html', 'context/schema.json'],
    ui: { entry: 'ui/index.html', bridge: 1 },
    capabilities: {
      imports: [
        'memoflow.goal.read:selected',
        'memoflow.task.propose',
        'memoflow.knowledge.read:selected',
      ],
      exports: [],
    },
    context: {
      datasets: [
        {
          id: 'demo.body',
          schemaVersion: 1,
          objectTypes: ['metric'],
          layers: ['daily'],
          retention: {},
          sensitivity: 'private',
          writePolicy: 'user_confirmed',
        },
      ],
    },
    contributes: {},
    ...overrides,
  });
}

function installation(state: PluginInstallation['state'] = 'enabled'): PluginInstallation {
  return {
    manifest: manifest(),
    repository: 'https://github.com/demo/body',
    codeDirectory: '/code/demo.body/1.0.0',
    state,
    generation: 1,
  };
}

function memoryDb(rows: Array<{ id: string; metadata: string }> = []) {
  const statements: Array<{ sql: string; args: unknown[] }> = [];
  const db = {
    getAll: async <T>() => rows.slice() as T[],
    execute: vi.fn(async (sql: string, args: unknown[]) => {
      statements.push({ sql, args });
      return {};
    }),
    writeTransaction: async <T>(work: (tx: unknown) => Promise<T>) => work(db),
  };
  return { db, statements };
}

const goal = { ok: true, data: { id: 'goal-1', title: 'Train' } };
const knowledgeSpaceId = 'KnowledgeSpaceId_550e8400-e29b-41d4-a716-446655440091';
const knowledgeDocumentId = 'kdoc_550e8400-e29b-41d4-a716-446655440090';
const note = {
  relativePath: 'training.md',
  knowledgeDocumentId,
  excerpt: '',
  contentHash: 'abc',
  aliases: [],
  title: 'Training',
  contentMarkdown: '# Training',
  frontmatter: {},
  size: 10,
  updatedAt: 1,
  outgoingLinks: [],
  tags: [],
};

describe('plugin composition and capability proxy skeleton', () => {
  it('exposes only catalogued imports for an active generation and fails stale handles', async () => {
    const { db } = memoryDb();
    const registry = new PluginRegistry(db as never);
    const record = installation();
    registry.installations.set('demo.body', record);
    const composed = composePlugins({
      db: db as never,
      paths: { pluginCodeRoot: '/code', pluginDataRoot: '/data' },
      registry,
      tools: new PluginToolRegistry(),
      capabilitySources: {
        goals: { getGoal: async () => goal as never },
        knowledge: {
          readNote: async () => note as never,
          getBinding: async () => ({ binding: { knowledgeSpaceId } }) as never,
          findNoteById: async (id: string) =>
            id === knowledgeDocumentId ? ({ binding: { knowledgeSpaceId }, note } as never) : null,
        },
      },
    });
    expect(composed.module.name).toBe('plugins');

    const capabilities = composed.createCapabilityProxy(record, {
      identityId: 'profile-1',
      selectedGoalIds: new Set(['goal-1']),
      selectedKnowledgeDocumentIds: new Set([knowledgeDocumentId]),
    });
    expect(await capabilities.require('memoflow.goal.read:selected')('goal-1')).toEqual(goal);
    await expect(
      capabilities.require('memoflow.goal.read:selected')('other'),
    ).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' });
    await expect(
      capabilities.require('memoflow.task.propose')({
        name: 'Train',
        importance: 'Moderate',
        schedule: { kind: 'OneTime', date: '2026-12-03', timing: { kind: 'AllDay' } },
      } as never),
    ).resolves.toMatchObject({ name: 'Train' });
    await expect(
      capabilities.require('memoflow.knowledge.read:selected')({ relativePath: 'training.md' }),
    ).resolves.toMatchObject({
      contentMarkdown: '# Training',
      // Acceptance ①: the consumer can cite the complete ref plus the source path.
      documentRef: { knowledgeSpaceId, documentId: knowledgeDocumentId },
      relativePath: 'training.md',
    });

    const handle = capabilities.require('memoflow.task.propose');
    record.generation++;
    await expect(handle({} as never)).rejects.toMatchObject({ code: 'STALE_HANDLE' });

    record.state = 'disabled';
    record.generation++;
    expect(() => capabilities.require('memoflow.task.propose')).toThrow(
      expect.objectContaining({ code: 'STALE_HANDLE' }),
    );
  });

  it('export revocation blocks tool, card and UI execution faces at once', async () => {
    const { db } = memoryDb();
    const registry = new PluginRegistry(db as never);
    const record = installation();
    record.manifest = manifest({
      capabilities: {
        imports: [],
        exports: ['plugin.demo.body.summary', 'plugin.demo.body.ui.panel'],
      },
    });
    registry.installations.set('demo.body', record);
    const tools = new PluginToolRegistry();
    composePlugins({
      db: db as never,
      paths: { pluginCodeRoot: '/code', pluginDataRoot: '/data' },
      registry,
      tools,
    });
    const execute = vi.fn(async () => ({ ok: true }));
    const tool = (name: string): PluginTool => ({
      name,
      description: name,
      inputSchema: z.object({}),
      outputSchema: z.object({ ok: z.boolean() }),
      effect: 'read',
      requiredScope: 'plugin:read',
      timeoutMs: 1000,
      idempotency: 'none',
      execute,
    });
    tools.register(record.manifest, 1, () => record.generation, [
      tool('plugin.demo.body.summary'),
      tool('plugin.demo.body.ui.panel'),
    ]);
    await expect(tools.invokeRead('plugin.demo.body.summary', {})).resolves.toEqual({ ok: true });
    await expect(tools.invokeOwned('demo.body', 'plugin.demo.body.ui.panel', {})).resolves.toEqual({
      ok: true,
    });

    await registry.saveGrants('demo.body', { imports: [], exports: [] });
    await expect(tools.invokeRead('plugin.demo.body.summary', {})).rejects.toThrow('UNAVAILABLE');
    await expect(tools.invokeOwned('demo.body', 'plugin.demo.body.ui.panel', {})).rejects.toThrow(
      'UNAVAILABLE',
    );
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('live knowledge selection authorizes by document id and removal revokes it', async () => {
    const { db } = memoryDb();
    const registry = new PluginRegistry(db as never);
    const record = installation();
    registry.installations.set('demo.body', record);
    const selection = new PluginSelectionStore('profile-1');
    selection.update({
      composer: [{ kind: 'knowledge_document', id: knowledgeDocumentId }],
      panel: null,
    });
    const composed = composePlugins({
      db: db as never,
      paths: { pluginCodeRoot: '/code', pluginDataRoot: '/data' },
      registry,
      tools: new PluginToolRegistry(),
      capabilitySources: {
        knowledge: {
          readNote: async () => note as never,
          getBinding: async () => ({ binding: { knowledgeSpaceId } }) as never,
          findNoteById: async (id: string) =>
            id === knowledgeDocumentId ? ({ binding: { knowledgeSpaceId }, note } as never) : null,
        },
      },
      pluginUi: { ports: {} as never, selectionStore: selection },
    });
    const read = () =>
      composed
        .createCapabilityProxy(record, {
          identityId: 'profile-1',
          selectedKnowledgeDocumentIds: selection.selectedKnowledgeDocumentIds(),
        })
        .require('memoflow.knowledge.read:selected')({ relativePath: 'training.md' });
    await expect(read()).resolves.toMatchObject({ relativePath: 'training.md' });
    selection.remove({ kind: 'knowledge_document', id: knowledgeDocumentId });
    await expect(read()).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' });
  });

  it('rejects an import that the plugin never declared', () => {
    const { db } = memoryDb();
    const registry = new PluginRegistry(db as never);
    const record = installation();
    registry.installations.set('demo.body', record);
    const composed = composePlugins({
      db: db as never,
      paths: { pluginCodeRoot: '/code', pluginDataRoot: '/data' },
      registry,
      tools: new PluginToolRegistry(),
      capabilitySources: { goals: { getGoal: async () => goal as never } },
    });
    const capabilities = composed.createCapabilityProxy(
      { ...record, manifest: manifest({ capabilities: { imports: [], exports: [] } }) },
      { identityId: 'profile-1', selectedGoalIds: new Set(['goal-1']) },
    );
    expect(() => capabilities.require('memoflow.goal.read:selected')).toThrow(
      expect.objectContaining({ code: 'NOT_DECLARED' }),
    );
  });

  it('re-reads import grants on every call so a grants-UI write applies without re-enabling', async () => {
    const { db } = memoryDb();
    const registry = new PluginRegistry(db as never);
    const record = installation();
    registry.installations.set('demo.body', record);
    const composed = composePlugins({
      db: db as never,
      paths: { pluginCodeRoot: '/code', pluginDataRoot: '/data' },
      registry,
      tools: new PluginToolRegistry(),
      capabilitySources: { goals: { getGoal: async () => goal as never } },
    });
    const capabilities = composed.createCapabilityProxy(record, {
      identityId: 'profile-1',
      selectedGoalIds: new Set(['goal-1']),
    });
    const input = {
      name: 'Train',
      importance: 'Moderate',
      schedule: { kind: 'OneTime', date: '2026-12-03', timing: { kind: 'AllDay' } },
    } as never;

    // No explicit row yet: the manifest declaration is granted in full.
    const propose = capabilities.require('memoflow.task.propose');
    await expect(propose(input)).resolves.toMatchObject({
      name: 'Train',
    });

    // Revoking an import rejects the next call on the same handle, generation
    // unchanged: the plugin keeps running, only the grant changed.
    await registry.saveGrants('demo.body', {
      imports: ['memoflow.goal.read:selected'],
      exports: [],
    });
    await expect(propose(input)).rejects.toMatchObject({
      code: 'NOT_AUTHORIZED',
    });
    expect(record.generation).toBe(1);

    // Re-granting restores the call immediately as well.
    await registry.saveGrants('demo.body', {
      imports: [
        'memoflow.goal.read:selected',
        'memoflow.task.propose',
        'memoflow.knowledge.read:selected',
      ],
      exports: [],
    });
    await expect(propose(input)).resolves.toMatchObject({
      name: 'Train',
    });
  });
});

describe('plugin tool registry authorization rechecks', () => {
  const PLUGIN_ID = 'demo.body';
  const READ = 'plugin.demo.body.summary';
  const WRITE = 'plugin.demo.body.save';
  const UI = 'plugin.demo.body.ui.panel';

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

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

  function setup(timeoutMs = 1000) {
    const { db } = memoryDb();
    const registry = new PluginRegistry(db as never);
    const record = installation();
    record.manifest = manifest({
      capabilities: { imports: [], exports: [READ, WRITE, UI] },
    });
    registry.installations.set(PLUGIN_ID, record);
    const tools = new PluginToolRegistry();
    composePlugins({
      db: db as never,
      paths: { pluginCodeRoot: '/code', pluginDataRoot: '/data' },
      registry,
      tools,
    });
    const execute = vi.fn(async (_input: unknown, _signal: AbortSignal) => ({ ok: true }));
    const makeTool = (
      name: string,
      effect: PluginTool['effect'] = 'read',
      timeout = timeoutMs,
    ): PluginTool => ({
      name,
      description: name,
      inputSchema: z.object({}).passthrough(),
      outputSchema: z.object({ ok: z.boolean() }),
      effect,
      requiredScope: 'plugin:read',
      timeoutMs: timeout,
      idempotency: 'none',
      execute,
    });
    tools.register(record.manifest, record.generation, () => record.generation, [
      makeTool(READ),
      makeTool(WRITE, 'write'),
      makeTool(UI),
    ]);
    return { registry, record, tools, execute, makeTool };
  }

  const toolContext = (
    authorize: () => Promise<void> = async () => {},
    signal = new AbortController().signal,
  ) =>
    ({
      authorize: vi.fn(authorize),
      track: async <T>(work: () => Promise<T>) => work(),
      signal,
    }) as never;

  const unavailable = {
    isError: true,
    content: [{ type: 'text', text: 'UNAVAILABLE' }],
  };

  it('does not execute a tool when its export is revoked while authorize is pending', async () => {
    const { registry, tools, execute } = setup();
    const authorizeGate = deferred<void>();
    const server = fakeMcpServer();
    tools.registerTools(
      server as never,
      toolContext(() => authorizeGate.promise),
    );
    const handler = server.handlers.get('plugin_demo_body_save')!;

    const pending = handler({});
    expect(execute).not.toHaveBeenCalled();
    await registry.saveGrants(PLUGIN_ID, { imports: [], exports: [] });
    authorizeGate.resolve(undefined);

    await expect(pending).resolves.toEqual(unavailable);
    expect(execute).not.toHaveBeenCalled();
  });

  it('does not execute a tool when its generation changes while authorize is pending', async () => {
    const { record, tools, execute } = setup();
    const authorizeGate = deferred<void>();
    const server = fakeMcpServer();
    tools.registerTools(
      server as never,
      toolContext(() => authorizeGate.promise),
    );
    const handler = server.handlers.get('plugin_demo_body_save')!;

    const pending = handler({});
    record.generation += 1;
    authorizeGate.resolve(undefined);

    await expect(pending).resolves.toEqual(unavailable);
    expect(execute).not.toHaveBeenCalled();
  });

  it('does not execute a tool when the caller cancels while authorize is pending', async () => {
    const { tools, execute } = setup();
    const authorizeGate = deferred<void>();
    const controller = new AbortController();
    const server = fakeMcpServer();
    tools.registerTools(
      server as never,
      toolContext(() => authorizeGate.promise, controller.signal),
    );
    const handler = server.handlers.get('plugin_demo_body_save')!;

    const pending = handler({});
    controller.abort();
    authorizeGate.resolve(undefined);

    await expect(pending).resolves.toEqual(unavailable);
    expect(execute).not.toHaveBeenCalled();
  });

  it('discards an invokeRead result revoked before it resolves', async () => {
    const { registry, tools, execute } = setup();
    const gate = deferred<{ ok: boolean }>();
    execute.mockImplementationOnce(async () => gate.promise);

    const pending = tools.invokeRead(READ, {});
    await registry.saveGrants(PLUGIN_ID, { imports: [], exports: [] });
    gate.resolve({ ok: true });

    await expect(pending).rejects.toThrow('UNAVAILABLE');
  });

  it('discards an invokeRead result whose generation changes before it resolves', async () => {
    const { record, tools, execute } = setup();
    const gate = deferred<{ ok: boolean }>();
    execute.mockImplementationOnce(async () => gate.promise);

    const pending = tools.invokeRead(READ, {});
    record.generation += 1;
    gate.resolve({ ok: true });

    await expect(pending).rejects.toThrow('UNAVAILABLE');
  });

  it('re-checks an owned UI export before executing after the authorize handoff', async () => {
    const { tools, execute } = setup();
    let checks = 0;
    tools.setExportGrantGate((pluginId, capability) => {
      if (pluginId !== PLUGIN_ID || capability !== UI) return true;
      checks += 1;
      return checks === 1;
    });

    await expect(tools.invokeOwned(PLUGIN_ID, UI, {})).rejects.toThrow('UNAVAILABLE');
    expect(execute).not.toHaveBeenCalled();
  });

  it('requires the exact raw capability name instead of a normalized alias', async () => {
    const { tools, execute } = setup();

    await expect(tools.invokeRead('plugin.demo.body-summary', {})).rejects.toThrow('UNAVAILABLE');
    expect(execute).not.toHaveBeenCalled();
    await expect(tools.invokeRead(READ, {})).resolves.toEqual({ ok: true });
    expect(execute).toHaveBeenCalledTimes(1);
    await expect(tools.invokeOwned(PLUGIN_ID, 'plugin.demo.body-ui.panel', {})).rejects.toThrow(
      'UNAVAILABLE',
    );
  });

  it('binds a captured MCP handler to its original registration across re-enable', async () => {
    const { record, tools, execute, makeTool } = setup();
    const server = fakeMcpServer();
    tools.registerTools(server as never, toolContext());
    const handler = server.handlers.get('plugin_demo_body_save')!;
    const replacementExecute = vi.fn(async () => ({ ok: true }));

    tools.unregister(PLUGIN_ID);
    record.generation += 1;
    tools.register(record.manifest, record.generation, () => record.generation, [
      { ...makeTool(WRITE, 'write'), execute: replacementExecute },
    ]);

    await expect(handler({})).resolves.toEqual(unavailable);
    expect(replacementExecute).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('times out a slow tool, aborts its signal and discards a late value', async () => {
    vi.useFakeTimers();
    try {
      const { tools, execute } = setup(1000);
      const gate = deferred<{ ok: boolean }>();
      const started = deferred<void>();
      let signal: AbortSignal | undefined;
      execute.mockImplementationOnce(async (_input, toolSignal) => {
        signal = toolSignal;
        started.resolve(undefined);
        return gate.promise;
      });
      const server = fakeMcpServer();
      tools.registerTools(server as never, toolContext());
      const handler = server.handlers.get('plugin_demo_body_save')!;

      const pending = handler({});
      await started.promise;
      await vi.advanceTimersByTimeAsync(1000);
      await expect(pending).resolves.toEqual(unavailable);
      expect(signal?.aborted).toBe(true);

      gate.resolve({ ok: true });
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the UI owner face closed to agent MCP and enforces the live grant', async () => {
    const { registry, record, tools, execute } = setup();
    const server = fakeMcpServer();
    tools.registerTools(server as never, toolContext());

    // The UI namespace is reserved for the owning plugin frame only.
    expect([...server.handlers.keys()]).not.toContain(UI);
    await expect(tools.invokeOwned(PLUGIN_ID, UI, {})).resolves.toEqual({ ok: true });
    await expect(tools.invokeOwned('demo.other', UI, {})).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });

    // Generation replacement makes an in-flight plugin handle stale.
    const stale = tools.invokeOwned(PLUGIN_ID, UI, {});
    record.generation += 1;
    await expect(stale).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(tools.invokeOwned(PLUGIN_ID, UI, {})).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });

    // Grant revocation closes the same call path.
    await registry.saveGrants(PLUGIN_ID, { imports: [], exports: [READ] });
    await expect(tools.invokeOwned(PLUGIN_ID, WRITE, {})).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
    expect(execute).toHaveBeenCalled();
  });
});

describe('knowledge capability owner-write boundary', () => {
  async function createRuntime() {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-plugin-knowledge-'));
    const vault = join(root, 'Vault');
    await fs.mkdir(vault, { recursive: true });
    const runtime = new LocalVaultRuntime({
      bindingFilePath: join(root, 'profile', 'local-vault-binding.json'),
      writeLedgerFilePath: join(root, 'profile', 'local-vault-write-ledger.json'),
      localProfileId: 'profile-1',
      platform: { selectDirectory: async () => vault, openExternal: async () => undefined },
      now: () => 1_750_000_000_000,
    });
    await runtime.selectVault();
    return { root, vault, runtime };
  }

  function knowledgeRecord(imports: readonly string[]): PluginInstallation {
    return {
      ...installation(),
      manifest: manifest({ capabilities: { imports: [...imports], exports: [] } }),
    };
  }

  it('writes a report through the capability facade and the existing owner port consistently', async () => {
    const { root, vault, runtime } = await createRuntime();
    try {
      const { db } = memoryDb();
      const registry = new PluginRegistry(db as never);
      const record = knowledgeRecord(['memoflow.knowledge.write:report']);
      registry.installations.set('demo.body', record);
      const composed = composePlugins({
        db: db as never,
        paths: { pluginCodeRoot: '/code', pluginDataRoot: '/data' },
        registry,
        tools: new PluginToolRegistry(),
        capabilitySources: { knowledge: runtime },
      });

      const capabilities = composed.createCapabilityProxy(record, { identityId: 'profile-1' });
      const input = {
        title: 'Weekly report',
        contentMarkdown: '# Weekly report\n\nProgress and risks.',
        relativePath: 'reports/weekly.md',
        requestId: 'report-weekly-1',
      };

      const ref = await capabilities.require('memoflow.knowledge.write:report')(input);
      expect(ref.documentId).toMatch(/^kdoc_/);

      // The file is visible immediately in the selected Vault.
      const written = await runtime.readNote({ relativePath: input.relativePath });
      expect(written.contentMarkdown).toContain('Progress and risks');
      expect(written.knowledgeDocumentId).toBe(ref.documentId);

      // The same input through the existing owner port replays the same note.
      const replay = await runtime.writeNote({
        operation: 'create',
        expectedBindingId: (await runtime.getBinding())!.binding.id,
        relativePath: input.relativePath,
        contentMarkdown: input.contentMarkdown,
        requestId: input.requestId,
      });
      expect(replay.created).toBe(false);
      expect(replay.note.knowledgeDocumentId).toBe(ref.documentId);

      // The returned documentRef is what Relation resolves from the same identity.
      const resolved = await new LocalVaultKnowledgeDocumentRefResolver(runtime).resolve(
        'profile-1',
        ref.documentId,
      );
      expect(resolved).toEqual(ref);

      // Re-submitting the report is idempotent and creates no duplicate note.
      const again = await capabilities.require('memoflow.knowledge.write:report')(input);
      expect(again).toEqual(ref);
      expect(await fs.readdir(join(vault, 'reports'))).toEqual(['weekly.md']);
    } finally {
      await runtime.dispose();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects an undeclared knowledge write and a selection owned by another plugin', async () => {
    const { root, runtime } = await createRuntime();
    try {
      const { db } = memoryDb();
      const registry = new PluginRegistry(db as never);
      const writer = knowledgeRecord(['memoflow.knowledge.write:report']);
      const reader: PluginInstallation = {
        ...knowledgeRecord(['memoflow.knowledge.read:selected']),
        manifest: manifest({
          id: 'demo.reader',
          capabilities: { imports: ['memoflow.knowledge.read:selected'], exports: [] },
        }),
      };
      const bystander: PluginInstallation = {
        ...knowledgeRecord([]),
        manifest: manifest({
          id: 'demo.bystander',
          capabilities: { imports: [], exports: [] },
        }),
      };
      registry.installations.set('demo.body', writer);
      registry.installations.set('demo.reader', reader);
      registry.installations.set('demo.bystander', bystander);
      const composed = composePlugins({
        db: db as never,
        paths: { pluginCodeRoot: '/code', pluginDataRoot: '/data' },
        registry,
        tools: new PluginToolRegistry(),
        capabilitySources: { knowledge: runtime },
      });

      // A plugin that never declared the capability cannot acquire it.
      const bystanderProxy = composed.createCapabilityProxy(bystander, { identityId: 'profile-1' });
      expect(() => bystanderProxy.require('memoflow.knowledge.write:report')).toThrow(
        expect.objectContaining({ code: 'NOT_DECLARED' }),
      );
      expect(() => bystanderProxy.require('memoflow.knowledge.read:selected')).toThrow(
        expect.objectContaining({ code: 'NOT_DECLARED' }),
      );

      // A reader cannot widen its own host selection to a path owned by another plugin.
      const readerProxy = composed.createCapabilityProxy(reader, {
        identityId: 'profile-1',
        selectedKnowledgeDocumentIds: new Set(),
      });
      const outside = { relativePath: 'other-plugin.md' };
      await expect(
        readerProxy.require('memoflow.knowledge.read:selected')(outside),
      ).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' });
    } finally {
      await runtime.dispose();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('context capability owner-write boundary', () => {
  const bodyDataset = {
    id: 'demo.body',
    schemaVersion: 1,
    objectTypes: ['assessment', 'training_plan'],
    layers: ['daily', 'digest'],
    retention: {},
    sensitivity: 'private',
    writePolicy: 'user_confirmed',
  };
  const readerDataset = { ...bodyDataset, id: 'demo.reader' };

  function contextManifest(
    imports: readonly string[],
    id = 'demo.body',
    datasets: unknown[] = [bodyDataset],
  ): PluginManifest {
    return manifest({
      id,
      capabilities: { imports: [...imports], exports: [] },
      context: { datasets },
    });
  }

  async function createContextService() {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-plugin-context-'));
    const files = join(root, 'files');
    const service = new MarkdownContextService(files, `file:${join(files, 'context-index.db')}`);
    await service.rebuildIndex();
    return { root, files, service };
  }

  const writeInput = {
    datasetId: 'demo.body',
    objectType: 'assessment',
    objectId: 'assessment-1',
    revision: null,
    status: 'user_confirmed',
    sourceRef: 'assessment:assessment-1',
    observedAt: '2026-12-06',
    layer: 'daily' as const,
    summary: '# Assessment\n膝盖 无痛\n## Training\n| 器材 | 重量 |\n| 哑铃 | 5kg |',
  };

  it('writes an assessment through the facade and the shared service indexes it', async () => {
    const { root, files, service } = await createContextService();
    try {
      const { db } = memoryDb();
      const registry = new PluginRegistry(db as never);
      const record = {
        ...installation(),
        manifest: contextManifest(['memoflow.context.read:own', 'memoflow.context.write:own']),
      };
      registry.installations.set('demo.body', record);
      const composed = composePlugins({
        db: db as never,
        paths: { pluginCodeRoot: '/code', pluginDataRoot: '/data' },
        registry,
        tools: new PluginToolRegistry(),
        capabilitySources: { context: service },
      });

      const capabilities = composed.createCapabilityProxy(record);
      const saved = await capabilities.require('memoflow.context.write:own')(writeInput);
      expect(saved).toMatchObject({
        datasetId: 'demo.body',
        objectType: 'assessment',
        objectId: 'assessment-1',
        layer: 'daily',
        status: 'user_confirmed',
        sourceRef: 'assessment:assessment-1',
        observedAt: '2026-12-06',
      });
      expect(saved.revision).toMatch(/^[a-f0-9]{64}$/);

      // The same service the AI runtime uses can search the written summary.
      const hits = await service.search('哑铃', { datasetId: 'demo.body' });
      expect(hits).toHaveLength(1);
      const source = await fs.readFile(join(files, hits[0].path), 'utf8');
      const frontmatter = JSON.parse(source.match(/^---\n([^\n]+)\n---\n/)![1]);
      expect(frontmatter).toMatchObject({
        datasetId: 'demo.body',
        objectType: 'assessment',
        objectId: 'assessment-1',
        layer: 'daily',
        status: 'user_confirmed',
        sourceRef: 'assessment:assessment-1',
        observedAt: '2026-12-06',
      });
      expect(frontmatter.revision).toMatch(/^[a-f0-9]{64}$/);

      const rows = await capabilities.require('memoflow.context.read:own')({
        datasetId: 'demo.body',
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        objectId: 'assessment-1',
        content: expect.stringContaining('哑铃'),
      });
    } finally {
      await service.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects another plugin dataset and metric/injury writes', async () => {
    const { root, service } = await createContextService();
    try {
      const { db } = memoryDb();
      const registry = new PluginRegistry(db as never);
      const writer = {
        ...installation(),
        manifest: contextManifest(['memoflow.context.write:own']),
      };
      const reader = {
        ...installation(),
        manifest: contextManifest(['memoflow.context.write:own'], 'demo.reader', [readerDataset]),
      };
      registry.installations.set('demo.body', writer);
      registry.installations.set('demo.reader', reader);
      const composed = composePlugins({
        db: db as never,
        paths: { pluginCodeRoot: '/code', pluginDataRoot: '/data' },
        registry,
        tools: new PluginToolRegistry(),
        capabilitySources: { context: service },
      });
      const write = composed.createCapabilityProxy(writer).require('memoflow.context.write:own');

      await expect(write({ ...writeInput, datasetId: 'demo.reader' })).rejects.toMatchObject({
        code: 'NOT_AUTHORIZED',
      });
      await expect(write({ ...writeInput, objectType: 'metric' })).rejects.toMatchObject({
        code: 'INVALID_INPUT',
      });
      await expect(write({ ...writeInput, objectType: 'injury' })).rejects.toMatchObject({
        code: 'INVALID_INPUT',
      });
    } finally {
      await service.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects a stale revision and keeps the service conflict semantics', async () => {
    const { root, service } = await createContextService();
    try {
      const { db } = memoryDb();
      const registry = new PluginRegistry(db as never);
      const record = {
        ...installation(),
        manifest: contextManifest(['memoflow.context.write:own']),
      };
      registry.installations.set('demo.body', record);
      const composed = composePlugins({
        db: db as never,
        paths: { pluginCodeRoot: '/code', pluginDataRoot: '/data' },
        registry,
        tools: new PluginToolRegistry(),
        capabilitySources: { context: service },
      });
      const write = composed.createCapabilityProxy(record).require('memoflow.context.write:own');

      const first = await write(writeInput);
      await expect(write({ ...writeInput, revision: 'stale-revision' })).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      const second = await write({ ...writeInput, revision: first.revision, summary: '# Updated' });
      expect(second.revision).not.toBe(first.revision);
    } finally {
      await service.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('reads only the caller owned dataset', async () => {
    const { root, service } = await createContextService();
    try {
      const { db } = memoryDb();
      const registry = new PluginRegistry(db as never);
      const writer = {
        ...installation(),
        manifest: contextManifest(['memoflow.context.read:own', 'memoflow.context.write:own']),
      };
      const reader = {
        ...installation(),
        manifest: contextManifest(
          ['memoflow.context.read:own', 'memoflow.context.write:own'],
          'demo.reader',
          [readerDataset],
        ),
      };
      registry.installations.set('demo.body', writer);
      registry.installations.set('demo.reader', reader);
      const composed = composePlugins({
        db: db as never,
        paths: { pluginCodeRoot: '/code', pluginDataRoot: '/data' },
        registry,
        tools: new PluginToolRegistry(),
        capabilitySources: { context: service },
      });

      await composed.createCapabilityProxy(writer).require('memoflow.context.write:own')(
        writeInput,
      );
      await composed.createCapabilityProxy(reader).require('memoflow.context.write:own')({
        ...writeInput,
        datasetId: 'demo.reader',
        objectType: 'training_plan',
        objectId: 'plan-1',
        sourceRef: 'plan:plan-1',
        summary: '# Plan\n哑铃 5kg',
      });

      const readOwn = composed.createCapabilityProxy(writer).require('memoflow.context.read:own');
      const rows = await readOwn({ datasetId: 'demo.body' });
      expect(rows.map((row) => row.datasetId)).toEqual(['demo.body']);
      expect(rows.map((row) => row.objectId)).toEqual(['assessment-1']);
      await expect(readOwn({ datasetId: 'demo.reader' })).rejects.toMatchObject({
        code: 'NOT_AUTHORIZED',
      });
    } finally {
      await service.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects an undeclared and a revoked context capability', async () => {
    const { root, service } = await createContextService();
    try {
      const { db } = memoryDb();
      const registry = new PluginRegistry(db as never);
      const writer = {
        ...installation(),
        manifest: contextManifest(['memoflow.context.write:own', 'memoflow.context.read:own']),
      };
      const bystander = {
        ...installation(),
        manifest: contextManifest([]),
      };
      registry.installations.set('demo.body', writer);
      registry.installations.set('demo.bystander', bystander);
      const composed = composePlugins({
        db: db as never,
        paths: { pluginCodeRoot: '/code', pluginDataRoot: '/data' },
        registry,
        tools: new PluginToolRegistry(),
        capabilitySources: { context: service },
      });

      expect(() =>
        composed.createCapabilityProxy(bystander).require('memoflow.context.write:own'),
      ).toThrow(expect.objectContaining({ code: 'NOT_DECLARED' }));

      await registry.saveGrants('demo.body', { imports: [], exports: [] });
      expect(() =>
        composed.createCapabilityProxy(writer).require('memoflow.context.write:own'),
      ).toThrow(expect.objectContaining({ code: 'NOT_AUTHORIZED' }));
    } finally {
      await service.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('relation and notification write closure', () => {
  const GOAL_ID = 'GoalId_550e8400-e29b-41d4-a716-446655440001';
  const OTHER_GOAL_ID = 'GoalId_550e8400-e29b-41d4-a716-446655440002';
  const ASSESSMENT_ID = 'assessment-550e8400-e29b-41d4-a716-446655440003';

  const bodyDataset = {
    id: 'demo.body',
    schemaVersion: 1,
    objectTypes: ['assessment', 'metric', 'injury', 'training_plan'],
    layers: ['daily', 'digest'],
    retention: {},
    sensitivity: 'private',
    writePolicy: 'user_confirmed',
  };

  function writeManifest(
    imports: readonly string[] = [
      'memoflow.relation.link:selected',
      'memoflow.notification.emit:self',
    ],
    id = 'demo.body',
    datasets: unknown[] = [bodyDataset],
  ): PluginManifest {
    return manifest({
      id,
      capabilities: { imports: [...imports], exports: [] },
      context: { datasets },
    });
  }

  function relationRepository() {
    const rows: Array<{
      identityId: string;
      subject: SubjectRef;
      relationType: RelationType;
      object: SubjectRef;
      dto: RelationDTO;
    }> = [];
    const sameRef = (left: SubjectRef, right: SubjectRef) =>
      left.type === right.type && subjectStorageId(left) === subjectStorageId(right);
    const repository = {
      async add(input: AddRelationInput): Promise<RelationDTO> {
        const existing = rows.find(
          (row) =>
            row.identityId === input.identityId &&
            row.relationType === input.relationType &&
            sameRef(row.subject, input.subject) &&
            sameRef(row.object, input.object),
        );
        if (existing) return existing.dto;
        const dto: RelationDTO = {
          id: `relation-${rows.length + 1}`,
          subject: input.subject,
          relationType: input.relationType,
          object: input.object,
          createdAt: rows.length + 1,
        };
        rows.push({ ...input, dto });
        return dto;
      },
      async findBySubject(identityId: string, subject: SubjectRef): Promise<RelationDTO[]> {
        return rows
          .filter((row) => row.identityId === identityId && sameRef(row.subject, subject))
          .map((row) => row.dto);
      },
      async findByObject(identityId: string, object: SubjectRef): Promise<RelationDTO[]> {
        return rows
          .filter((row) => row.identityId === identityId && sameRef(row.object, object))
          .map((row) => row.dto);
      },
    } as unknown as RelationRepository;
    return { repository, rows };
  }

  function notificationWriter() {
    const sent: NotificationRequestedOutboxInput[] = [];
    const writer = {
      async enqueueNotificationRequested(input: NotificationRequestedOutboxInput) {
        sent.push(input);
        return { operationId: input.operationId };
      },
    } as never;
    return { writer, sent };
  }

  const noopPorts = {
    protocol: { handle: () => undefined, unhandle: () => undefined },
    ipc: { handle: () => undefined, removeHandler: () => undefined, send: () => undefined },
  };

  async function composeWriteClosure(
    options: {
      imports?: readonly string[];
      id?: string;
      state?: PluginInstallation['state'];
      selectedGoalIds?: ReadonlySet<string>;
      /** `false` omits `pluginUi.selection`, i.e. a caller that never passes one. */
      withSelection?: boolean;
    } = {},
  ) {
    const { db } = memoryDb();
    const registry = new PluginRegistry(db as never);
    const record: PluginInstallation = {
      ...installation(options.state ?? 'enabled'),
      manifest: writeManifest(options.imports, options.id),
    };
    registry.installations.set(record.manifest.id, record);
    const relation = relationRepository();
    const notification = notificationWriter();
    const goals = { getGoal: vi.fn(async (id: string) => ({ id, title: 'Train' })) };
    const composed = composePlugins({
      db: db as never,
      paths: { pluginCodeRoot: '/code', pluginDataRoot: '/data' },
      registry,
      tools: new PluginToolRegistry(),
      capabilitySources: {
        goals: goals as never,
        relation: new RelationService(relation.repository),
        notification: notification.writer,
      },
      pluginUi:
        options.withSelection === false
          ? { ports: noopPorts }
          : {
              ports: noopPorts,
              selection: {
                identityId: 'profile-1',
                selectedGoalIds: options.selectedGoalIds ?? new Set([GOAL_ID]),
              },
            },
    });
    return { registry, record, composed, relation, notification, goals };
  }

  async function callTool(
    composed: ReturnType<typeof composePlugins>,
    session: string,
    capability: string,
    input: unknown,
  ) {
    return composed.ui.remoteRequest({
      protocol: PLUGIN_UI_PROTOCOL_VERSION,
      session,
      method: 'callTool',
      params: { capability, input },
    });
  }

  const externalAssessment = {
    type: 'external' as const,
    pluginId: 'demo.body',
    datasetId: 'demo.body',
    objectType: 'assessment',
    objectId: ASSESSMENT_ID,
  };

  it('links a selected Goal to the caller dataset assessment through the bridge and owner service', async () => {
    const { composed, relation } = await composeWriteClosure();
    const { session } = composed.ui.openSession('demo.body');
    const input = {
      subject: { type: 'goal', id: GOAL_ID },
      relationType: 'references',
      object: externalAssessment,
    };
    const response = await callTool(composed, session, 'memoflow.relation.link:selected', input);
    expect(response).toMatchObject({
      ok: true,
      result: {
        result: {
          subject: { type: 'goal', id: GOAL_ID },
          relationType: 'references',
          object: externalAssessment,
        },
      },
    });

    // The edge is visible through the same RelationService the host AI uses.
    const service = new RelationService(relation.repository);
    const forward = await service.forward('profile-1', { type: 'goal', id: GOAL_ID });
    expect(forward).toHaveLength(1);
    expect(forward[0]).toMatchObject({
      subject: { type: 'goal', id: GOAL_ID },
      relationType: 'references',
      object: externalAssessment,
    });
    const reverse = await service.reverse('profile-1', externalAssessment);
    expect(reverse.map((edge) => edge.subject)).toEqual([{ type: 'goal', id: GOAL_ID }]);

    // Replaying the same link is idempotent at the owner service.
    const again = await callTool(composed, session, 'memoflow.relation.link:selected', input);
    expect(again).toMatchObject({ ok: true, result: { result: { id: forward[0].id } } });
    expect(relation.rows).toHaveLength(1);
  });

  it('rejects another plugin id, another dataset and unselected goals', async () => {
    const { composed } = await composeWriteClosure();
    const { session } = composed.ui.openSession('demo.body');

    for (const object of [
      { ...externalAssessment, pluginId: 'other.plugin' },
      { ...externalAssessment, datasetId: 'demo.other' },
    ]) {
      const response = await callTool(composed, session, 'memoflow.relation.link:selected', {
        subject: { type: 'goal', id: GOAL_ID },
        relationType: 'references',
        object,
      });
      expect(response).toMatchObject({
        ok: false,
        error: { code: 'BRIDGE_TARGET_REJECTED', details: 'NOT_AUTHORIZED' },
      });
    }

    const unselected = await callTool(composed, session, 'memoflow.relation.link:selected', {
      subject: { type: 'goal', id: OTHER_GOAL_ID },
      relationType: 'references',
      object: externalAssessment,
    });
    expect(unselected).toMatchObject({
      ok: false,
      error: { code: 'BRIDGE_TARGET_REJECTED', details: 'NOT_AUTHORIZED' },
    });
  });

  it('rejects metric, injury and training_plan links and forged note identities', async () => {
    const { composed } = await composeWriteClosure();
    const { session } = composed.ui.openSession('demo.body');

    for (const objectType of ['metric', 'injury', 'training_plan']) {
      const response = await callTool(composed, session, 'memoflow.relation.link:selected', {
        subject: { type: 'goal', id: GOAL_ID },
        relationType: 'references',
        object: { ...externalAssessment, objectType },
      });
      expect(response).toMatchObject({
        ok: false,
        error: { code: 'BRIDGE_TARGET_REJECTED', details: 'INVALID_INPUT' },
      });
    }

    const note = await callTool(composed, session, 'memoflow.relation.link:selected', {
      subject: { type: 'note', id: 'kdoc_550e8400-e29b-41d4-a716-446655440090' },
      relationType: 'references',
      object: externalAssessment,
    });
    expect(note).toMatchObject({
      ok: false,
      error: { code: 'BRIDGE_TARGET_REJECTED', details: 'INVALID_INPUT' },
    });

    const forged = await callTool(composed, session, 'memoflow.relation.link:selected', {
      subject: { type: 'note' },
      relationType: 'references',
      object: externalAssessment,
    });
    expect(forged).toMatchObject({
      ok: false,
      error: { code: 'BRIDGE_TARGET_REJECTED', details: 'INVALID_INPUT' },
    });
  });

  it('emits a plugin-attributed notification through the durable writer seam', async () => {
    const { composed, notification } = await composeWriteClosure();
    const { session } = composed.ui.openSession('demo.body');
    const response = await callTool(composed, session, 'memoflow.notification.emit:self', {
      title: '评估已完成',
      content: '膝盖无痛，建议维持 5kg。',
    });
    expect(response).toMatchObject({
      ok: true,
      result: { result: { operationId: expect.any(String) } },
    });
    expect(notification.sent).toHaveLength(1);
    const request = notification.sent[0];
    expect(request).toMatchObject({
      operationId: expect.stringContaining('plugin-notification:demo.body:'),
      envelope: {
        identityId: 'profile-1',
        source: 'demo.body',
        workflowKey: 'plugin.notification',
        content: { title: '评估已完成', content: '膝盖无痛，建议维持 5kg。' },
        suggestedChannels: [NotificationChannelType.InApp],
      },
    });
    const receipt = (response as { result: { result: { operationId: string } } }).result.result;
    expect(receipt.operationId).toBe(request.operationId);
  });

  it('rejects impersonation, extra fields and over-limit text', async () => {
    const { composed } = await composeWriteClosure();
    const { session } = composed.ui.openSession('demo.body');

    for (const input of [
      { title: 'Hello', content: 'Body', pluginId: 'evil.plugin' },
      { title: 'Hello', content: 'Body', identityId: 'other-profile' },
      { title: 'x'.repeat(201), content: 'Body' },
      { title: 'Hello', content: 'y'.repeat(10_001) },
    ]) {
      const response = await callTool(composed, session, 'memoflow.notification.emit:self', input);
      expect(response).toMatchObject({
        ok: false,
        error: { code: 'BRIDGE_TARGET_REJECTED', details: 'INVALID_INPUT' },
      });
    }
  });

  it('rejects undeclared and revoked relation/notification capabilities', async () => {
    const bystander = await composeWriteClosure({ imports: [], id: 'demo.bystander' });
    const bystanderSession = bystander.composed.ui.openSession('demo.bystander').session;
    for (const capability of [
      'memoflow.relation.link:selected',
      'memoflow.notification.emit:self',
    ]) {
      const response = await callTool(bystander.composed, bystanderSession, capability, {});
      expect(response).toMatchObject({
        ok: false,
        error: { code: 'BRIDGE_TARGET_REJECTED', details: 'NOT_DECLARED' },
      });
    }

    const { composed, registry } = await composeWriteClosure();
    const { session } = composed.ui.openSession('demo.body');
    await registry.saveGrants('demo.body', { imports: [], exports: [] });
    for (const capability of [
      'memoflow.relation.link:selected',
      'memoflow.notification.emit:self',
    ]) {
      const response = await callTool(composed, session, capability, {});
      expect(response).toMatchObject({
        ok: false,
        error: { code: 'BRIDGE_TARGET_REJECTED', details: 'NOT_AUTHORIZED' },
      });
    }
  });

  it('binds host-owned goal, relation and notification through the bridge when a selection is supplied', async () => {
    const { composed, relation, notification, goals } = await composeWriteClosure({
      imports: [
        'memoflow.goal.read:selected',
        'memoflow.relation.link:selected',
        'memoflow.notification.emit:self',
      ],
    });
    const { session } = composed.ui.openSession('demo.body');

    // Identity is host-owned: the facade reads the selected Goal for the host
    // identity, never a value the plugin supplied.
    const goalResponse = await callTool(composed, session, 'memoflow.goal.read:selected', GOAL_ID);
    expect(goalResponse).toMatchObject({
      ok: true,
      result: { result: { id: GOAL_ID, title: 'Train' } },
    });
    expect(goals.getGoal).toHaveBeenCalledWith(GOAL_ID, 'profile-1');

    // The edge lands in the shared RelationService, attributed to the caller.
    const linkResponse = await callTool(composed, session, 'memoflow.relation.link:selected', {
      subject: { type: 'goal', id: GOAL_ID },
      relationType: 'references',
      object: externalAssessment,
    });
    expect(linkResponse).toMatchObject({ ok: true });
    expect(relation.rows).toHaveLength(1);
    expect(relation.rows[0]).toMatchObject({
      identityId: 'profile-1',
      relationType: 'references',
      object: { pluginId: 'demo.body', datasetId: 'demo.body', objectType: 'assessment' },
    });

    // The durable writer receives a request sourced from the calling plugin.
    const emitResponse = await callTool(composed, session, 'memoflow.notification.emit:self', {
      title: '评估完成',
      content: '膝盖无痛',
    });
    expect(emitResponse).toMatchObject({
      ok: true,
      result: { result: { operationId: expect.any(String) } },
    });
    expect(notification.sent).toHaveLength(1);
    expect(notification.sent[0]).toMatchObject({
      envelope: { identityId: 'profile-1', source: 'demo.body' },
    });
  });

  it('keeps goal, relation and notification unavailable when no selection is supplied', async () => {
    const { composed } = await composeWriteClosure({
      imports: [
        'memoflow.goal.read:selected',
        'memoflow.relation.link:selected',
        'memoflow.notification.emit:self',
      ],
      withSelection: false,
    });
    const { session } = composed.ui.openSession('demo.body');

    for (const [capability, input] of [
      ['memoflow.goal.read:selected', GOAL_ID],
      [
        'memoflow.relation.link:selected',
        {
          subject: { type: 'goal', id: GOAL_ID },
          relationType: 'references',
          object: externalAssessment,
        },
      ],
      ['memoflow.notification.emit:self', { title: 'Title', content: 'Body' }],
    ] as const) {
      const response = await callTool(composed, session, capability, input);
      expect(response).toMatchObject({
        ok: false,
        error: { code: 'BRIDGE_TARGET_REJECTED', details: 'UNAVAILABLE' },
      });
    }
  });

  it('keeps the goal selection empty and rejects an unselected Goal link', async () => {
    const { composed } = await composeWriteClosure({
      imports: ['memoflow.goal.read:selected', 'memoflow.relation.link:selected'],
      selectedGoalIds: new Set<string>(),
    });
    const { session } = composed.ui.openSession('demo.body');

    const goalResponse = await callTool(composed, session, 'memoflow.goal.read:selected', GOAL_ID);
    expect(goalResponse).toMatchObject({
      ok: false,
      error: { code: 'BRIDGE_TARGET_REJECTED', details: 'NOT_AUTHORIZED' },
    });

    const linkResponse = await callTool(composed, session, 'memoflow.relation.link:selected', {
      subject: { type: 'goal', id: GOAL_ID },
      relationType: 'references',
      object: externalAssessment,
    });
    expect(linkResponse).toMatchObject({
      ok: false,
      error: { code: 'BRIDGE_TARGET_REJECTED', details: 'NOT_AUTHORIZED' },
    });
  });
});

describe('desktop plugin hosting skeleton', () => {
  it('creates profile data, marks dataset source-disabled and removes only plugin-owned paths', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-plugin-host-'));
    const codeRoot = join(root, 'code');
    const dataRoot = join(root, 'data');
    const codeDirectory = join(codeRoot, 'demo.body', '1.0.0');
    await fs.mkdir(codeDirectory, { recursive: true });
    await fs.writeFile(join(codeDirectory, 'manifest.json'), '{}');
    const { db, statements } = memoryDb([
      {
        id: 'demo.body:demo.body',
        metadata: JSON.stringify({ id: 'demo.body', sourceDisabled: false }),
      },
    ]);
    const host = new DesktopPluginHost(codeRoot, dataRoot, db as never);
    const record = { ...installation(), codeDirectory };

    const handle = await host.start(record);
    expect(handle.tools).toEqual([]);
    await expect(fs.stat(join(dataRoot, 'demo.body', 'context'))).resolves.toBeTruthy();

    await host.setSourceDisabled('demo.body', true);
    expect(statements[0]?.sql).toContain('UPDATE plugin_datasets');
    expect(JSON.parse(String(statements[0]?.args[0]))).toMatchObject({ sourceDisabled: true });

    await host.deleteData('demo.body');
    await expect(fs.stat(join(dataRoot, 'demo.body'))).rejects.toMatchObject({ code: 'ENOENT' });

    await host.removeCode(record);
    await expect(fs.stat(codeDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      host.removeCode({ ...record, codeDirectory: join(root, 'outside') }),
    ).rejects.toThrow('INVALID_PATH');
    await expect(host.removeCode({ ...record, codeDirectory: codeRoot })).rejects.toThrow(
      'INVALID_PATH',
    );
    await fs.rm(root, { recursive: true, force: true });
  });
});

describe('plugin local tool providers', () => {
  const PROVIDER_PLUGIN = 'fixture.demo';
  type Provider = {
    toolsFor: (
      installation: Readonly<PluginInstallation>,
    ) => readonly PluginTool[] | Promise<readonly PluginTool[]>;
  };
  type Handler = (input: Record<string, unknown>) => Promise<{
    content: Array<{ type: 'text'; text: string }>;
    isError?: boolean;
  }>;

  const readTool = (name: string, value = 72.4): PluginTool => ({
    name,
    description: 'fixture read',
    inputSchema: z.object({}),
    outputSchema: z.object({ value: z.number() }),
    effect: 'read',
    requiredScope: 'knowledge:read',
    timeoutMs: 1000,
    idempotency: 'none',
    execute: async () => ({ value }),
  });

  const providerManifest = (exports: readonly string[] = []): PluginManifest =>
    manifest({
      id: PROVIDER_PLUGIN,
      publisher: { id: 'fixture' },
      capabilities: { imports: [], exports: [...exports] },
      context: { datasets: [] },
    });

  function fakeMcpServer() {
    const handlers = new Map<string, Handler>();
    return {
      handlers,
      registerTool: vi.fn((name: string, _config: unknown, handler: Handler) => {
        handlers.set(name, handler);
      }),
    };
  }

  function toolContext() {
    return {
      authorize: vi.fn(async () => {}),
      track: async <T>(work: () => Promise<T>) => work(),
      // The registry only listens for abort; a fresh signal is enough here.
      signal: new AbortController().signal,
    } as never;
  }

  async function setup(providers: ReadonlyMap<string, Provider> | undefined, exports: string[]) {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-plugin-local-tools-'));
    const { db } = memoryDb();
    const registry = new PluginRegistry(db as never);
    const record: PluginInstallation = {
      manifest: providerManifest(exports),
      repository: 'https://github.com/fixture/demo',
      codeDirectory: join(root, 'code', PROVIDER_PLUGIN),
      state: 'installed',
      generation: 1,
    };
    registry.installations.set(PROVIDER_PLUGIN, record);
    const tools = new PluginToolRegistry();
    const composed = composePlugins({
      db: db as never,
      paths: { pluginCodeRoot: join(root, 'code'), pluginDataRoot: join(root, 'data') },
      registry,
      tools,
      localToolProviders: providers,
    });
    return { root, registry, tools, composed };
  }

  it('registers a provider tool on enable, snapshots it into the single MCP server and unregisters on disable', async () => {
    const providers = new Map<string, Provider>([
      [PROVIDER_PLUGIN, { toolsFor: async () => [readTool('plugin.fixture.demo.get')] }],
    ]);
    const { root, registry, tools, composed } = await setup(providers, ['plugin.fixture.demo.get']);
    try {
      await composed.supervisor.enable(PROVIDER_PLUGIN);
      expect(registry.installations.get(PROVIDER_PLUGIN)?.state).toBe('enabled');
      expect(tools.list()).toEqual(['plugin_fixture_demo_get']);

      const server = fakeMcpServer();
      tools.registerTools(server as never, toolContext());
      expect([...server.handlers.keys()]).toEqual(['plugin_fixture_demo_get']);
      const handler = server.handlers.get('plugin_fixture_demo_get')!;
      await expect(handler({})).resolves.toEqual({
        content: [{ type: 'text', text: JSON.stringify({ value: 72.4 }) }],
      });

      // Disable invalidates the generation and clears the registry; a handler
      // captured from an older request snapshot now reports UNAVAILABLE.
      await composed.supervisor.disable(PROVIDER_PLUGIN);
      expect(tools.list()).toEqual([]);
      await expect(handler({})).resolves.toEqual({
        isError: true,
        content: [{ type: 'text', text: 'UNAVAILABLE' }],
      });

      const afterDisable = fakeMcpServer();
      tools.registerTools(afterDisable as never, toolContext());
      expect([...afterDisable.handlers.keys()]).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rolls back enable when the provider throws and when the tool is undeclared', async () => {
    const throwing = new Map<string, Provider>([
      [
        PROVIDER_PLUGIN,
        {
          toolsFor: () => {
            throw new Error('PROVIDER_FAILED');
          },
        },
      ],
    ]);
    const thrown = await setup(throwing, ['plugin.fixture.demo.get']);
    try {
      await expect(thrown.composed.supervisor.enable(PROVIDER_PLUGIN)).rejects.toThrow(
        'PROVIDER_FAILED',
      );
      expect(thrown.registry.installations.get(PROVIDER_PLUGIN)?.state).toBe('installed');
      expect(thrown.tools.list()).toEqual([]);
    } finally {
      await fs.rm(thrown.root, { recursive: true, force: true });
    }

    const undeclared = new Map<string, Provider>([
      [PROVIDER_PLUGIN, { toolsFor: async () => [readTool('plugin.fixture.demo.hidden')] }],
    ]);
    const hidden = await setup(undeclared, ['plugin.fixture.demo.get']);
    try {
      await expect(hidden.composed.supervisor.enable(PROVIDER_PLUGIN)).rejects.toThrow(
        'NOT_DECLARED',
      );
      expect(hidden.registry.installations.get(PROVIDER_PLUGIN)?.state).toBe('installed');
      expect(hidden.tools.list()).toEqual([]);
    } finally {
      await fs.rm(hidden.root, { recursive: true, force: true });
    }
  });

  it('keeps the registry tool limit and stays empty when no provider is registered', async () => {
    const names = Array.from({ length: 11 }, (_, index) => `plugin.fixture.demo.t${index}`);
    const overflowing = new Map<string, Provider>([
      [PROVIDER_PLUGIN, { toolsFor: async () => names.map((name) => readTool(name)) }],
    ]);
    const limited = await setup(overflowing, names);
    try {
      await expect(limited.composed.supervisor.enable(PROVIDER_PLUGIN)).rejects.toThrow(
        'TOOL_LIMIT',
      );
      expect(limited.registry.installations.get(PROVIDER_PLUGIN)?.state).toBe('installed');
      expect(limited.tools.list()).toEqual([]);
    } finally {
      await fs.rm(limited.root, { recursive: true, force: true });
    }

    // Production regression: an enabled plugin with no provider still exposes
    // no tools, exactly as before this seam existed.
    const none = await setup(undefined, ['plugin.fixture.demo.get']);
    try {
      await none.composed.supervisor.enable(PROVIDER_PLUGIN);
      expect(none.registry.installations.get(PROVIDER_PLUGIN)?.state).toBe('enabled');
      expect(none.tools.list()).toEqual([]);
      const server = fakeMcpServer();
      none.tools.registerTools(server as never, toolContext());
      expect([...server.handlers.keys()]).toEqual([]);
    } finally {
      await fs.rm(none.root, { recursive: true, force: true });
    }
  });

  it('rejects a second provider for the same plugin id', () => {
    const registry = new PluginLocalToolProviderRegistry();
    registry.register(PROVIDER_PLUGIN, { toolsFor: async () => [] });
    expect(() => registry.register(PROVIDER_PLUGIN, { toolsFor: async () => [] })).toThrow(
      'DUPLICATE_PROVIDER',
    );
    expect(registry.providers.size).toBe(1);
  });
});
