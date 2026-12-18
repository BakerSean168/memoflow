import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PluginManifestSchema } from '@memoflow/plugin-contracts';

/**
 * Goal desktop runtime composer surface.
 * 目标 desktop runtime composer 表面契约。
 *
 * Locks the Step 4 wiring: the desktop profile composition
 * (apps/desktop/src/main/runtime/profile-composition.ts, split out of main.ts
 * in #1677 Phase 3) must compose goal through the runtime composer and must no
 * longer reference the retired
 * `createGoalElectronModule` transport factory or the `@memoflow/goal/electron`
 * seam. The composer must only touch the narrow seams the plan allows.
 *
 * 锁定 Step 4 接线：apps/desktop/src/main/runtime/profile-composition.ts（#1677 Phase 3
 * 从 main.ts 抽出）必须通过 runtime composer 组装目标，
 * 且不再引用已退役的 `createGoalElectronModule` transport 工厂或
 * `@memoflow/goal/electron` seam。composer 只允许接触计划允许的窄 seam。
 */
describe('goal desktop runtime composer surface', () => {
  // #1677 Phase 3 split: the per-Profile business-module assembly moved from
  // `main.ts` to `runtime/profile-composition.ts`; the entry stays a thin shell.
  const profileComposition = readFileSync(resolve(__dirname, 'profile-composition.ts'), 'utf8');
  const composer = readFileSync(resolve(__dirname, 'compose-goal.ts'), 'utf8');

  it('profile composition reuses owner read instances across Goal core, Goal Workspace and Goal Knowledge transports', () => {
    expect(profileComposition).toContain("from './compose-goal'");
    expect(profileComposition).toMatch(
      /const taskGoalContextReadPort = new PowerSyncTaskBindingReadPort\(\s*db,\s*settingElectronModule\.userTimeContextPort,?\s*\)/,
    );
    expect(profileComposition).toContain(
      'const relationRepository = new PowerSyncRelationRepository(db);',
    );
    expect(profileComposition).toContain('const goalKnowledgeService = new GoalKnowledgeService(');
    expect(profileComposition).toMatch(/taskBindingReadPort:\s*taskGoalContextReadPort/);
    expect(profileComposition).toMatch(/taskContextReadPort:\s*taskGoalContextReadPort/);
    expect(profileComposition).toMatch(/knowledgeRelationReadPort:\s*goalKnowledgeService/);
    expect(profileComposition).toContain('createGoalKnowledgeElectronModule({');
    expect(profileComposition).toContain('service: goalKnowledgeService');
    expect(profileComposition).toContain('createGoalWorkspaceElectronModule({');
    expect(profileComposition).toContain('port: goalWorkspaceService');
    expect(profileComposition).toContain('.register(goalComposed.module)');
    expect(profileComposition).toContain('.register(goalWorkspaceElectronModule)');
  });

  it('profile composition no longer references createGoalElectronModule or the goal/electron seam', () => {
    expect(profileComposition).not.toMatch(/\bcreateGoalElectronModule\b/);
    expect(profileComposition).not.toContain("from '@memoflow/goal/electron'");
  });

  it('composer selects PowerSync adapters and returns the module plus repository view', () => {
    expect(composer).toContain('interface ComposeGoalDependencies');
    expect(composer).toContain('createGoalPowerSyncRepositories');
    expect(composer).toContain('createGoalPowerSyncDeletionTransactionRunner');
    expect(composer).toContain('relationCleanupFactory');
    expect(composer).toContain('repositories');
    expect(composer).toContain('createGoalPortableCapability');
    expect(composer).toContain(
      'portableCapability: createGoalPortableCapability(instance.api, instance.portability)',
    );
    expect(composer).toContain("from '@memoflow/goal/electron'");
    expect(composer).not.toMatch(/@memoflow\/goal\/server/);
    expect(composer).not.toMatch(/@memoflow\/goal\/infrastructure/);
  });
});

describe('plugin business capability consumer', () => {
  it('reads Goal, proposes Task and reads Knowledge only through catalogued facades', async () => {
    const { BusinessCapabilityCatalog } = await import('../plugins/business-capability-catalog');
    const { createPluginCapabilityProxy } = await import('../plugins/plugin-capability-proxy');
    const { createGoalCapabilityFacade } = await import('../plugins/goal-capability-facade');
    const { createTaskCapabilityFacade } = await import('../plugins/task-capability-facade');
    const { createKnowledgeCapabilityFacade } =
      await import('../plugins/knowledge-capability-facade');
    const catalog = new BusinessCapabilityCatalog();
    const ids = new Set(catalog.list().map((entry) => entry.id));
    let generation = 1;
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
    const goalFacade = createGoalCapabilityFacade(
      { getGoal: async () => goal as never },
      'profile-1',
      new Set(['goal-1']),
    );
    const knowledgeFacade = createKnowledgeCapabilityFacade(
      {
        readNote: async () => note as never,
        getBinding: async () => ({ binding: { knowledgeSpaceId } }) as never,
        findNoteById: async (id: string) =>
          id === knowledgeDocumentId ? ({ binding: { knowledgeSpaceId }, note } as never) : null,
      },
      new Set([knowledgeDocumentId]),
    );
    const taskFacade = createTaskCapabilityFacade();
    const bindings = {
      'memoflow.goal.read:selected': goalFacade.readSelected,
      'memoflow.task.propose': taskFacade.propose,
      'memoflow.knowledge.read:selected': knowledgeFacade.readSelected,
    };
    const session = {
      pluginId: 'test.consumer',
      declared: ids,
      granted: ids,
      generation: 1,
      currentGeneration: () => generation,
      enabled: () => true,
    };
    const capabilities = createPluginCapabilityProxy(catalog, bindings, session);
    expect(catalog.list()).toHaveLength(8);
    expect(catalog.get('memoflow.context.read:own')).toMatchObject({
      owner: 'context',
      kind: 'query',
      effects: ['read'],
      surfaces: ['desktop'],
      timeoutMs: 5000,
      idempotency: 'none',
    });
    expect(catalog.get('memoflow.context.write:own')).toMatchObject({
      owner: 'context',
      kind: 'command',
      effects: ['write'],
      surfaces: ['desktop'],
      timeoutMs: 10000,
      idempotency: 'none',
    });
    expect(catalog.get('memoflow.relation.link:selected')).toMatchObject({
      owner: 'relation',
      kind: 'command',
      effects: ['write'],
      surfaces: ['desktop'],
      timeoutMs: 5000,
      idempotency: 'none',
    });
    expect(catalog.get('memoflow.notification.emit:self')).toMatchObject({
      owner: 'notification',
      kind: 'command',
      effects: ['write'],
      surfaces: ['desktop'],
      timeoutMs: 5000,
      idempotency: 'none',
    });
    expect(await capabilities.require('memoflow.goal.read:selected')('goal-1')).toEqual(goal);
    await expect(
      capabilities.require('memoflow.goal.read:selected')('other-goal'),
    ).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' });
    const input = {
      name: 'Train',
      importance: 'Moderate',
      schedule: { kind: 'OneTime', date: '2026-12-03', timing: { kind: 'AllDay' } },
    };
    await expect(
      capabilities.require('memoflow.task.propose')(input as never),
    ).resolves.toMatchObject({ name: 'Train' });
    await expect(
      capabilities.require('memoflow.knowledge.read:selected')({ relativePath: 'training.md' }),
    ).resolves.toMatchObject({
      contentMarkdown: '# Training',
      // Acceptance ①: the consumer can cite the complete ref plus the source path.
      documentRef: { knowledgeSpaceId, documentId: knowledgeDocumentId },
      relativePath: 'training.md',
    });
    const foreign = createPluginCapabilityProxy(catalog, bindings, {
      ...session,
      granted: new Set(),
    });
    expect(() => foreign.require('memoflow.knowledge.read:selected')).toThrow(
      expect.objectContaining({ code: 'NOT_AUTHORIZED' }),
    );
    const undeclared = createPluginCapabilityProxy(catalog, bindings, {
      ...session,
      declared: new Set(),
    });
    expect(() => undeclared.require('memoflow.task.propose')).toThrow(
      expect.objectContaining({ code: 'NOT_DECLARED' }),
    );
    const handle = capabilities.require('memoflow.goal.read:selected');
    generation++;
    await expect(handle('goal-1')).rejects.toMatchObject({ code: 'STALE_HANDLE' });
    expect(Object.keys(goalFacade)).toEqual(['readSelected']);
    expect(() => new BusinessCapabilityCatalog([...catalog.list(), catalog.list()[0]!])).toThrow(
      expect.objectContaining({ code: 'DUPLICATE_CAPABILITY' }),
    );
  });
});

describe('plugin runtime package and tool boundaries', () => {
  async function fixture() {
    return PluginManifestSchema.parse({
      manifestVersion: 1,
      id: 'demo.body',
      version: '1.0.0',
      publisher: { id: 'demo' },
      engines: { memoflowPluginApi: '^1.0.0' },
      platforms: ['desktop'],
      artifacts: ['ui/index.html', 'context/schema.json'],
      ui: { entry: 'ui/index.html', bridge: 1 },
      capabilities: { imports: [], exports: ['plugin.demo.body.summary'] },
      context: { datasets: [] },
      contributes: {},
    });
  }
  it('validates version and every package checksum, and accepts repository shorthand', async () => {
    const { createHash } = await import('node:crypto');
    const { parsePluginSource, validatePluginPackage } =
      await import('../plugins/plugin-installer');
    expect(parsePluginSource('https://github.com/demo/body.git@1.0.0')).toMatchObject({
      owner: 'demo',
      repo: 'body',
      tag: '1.0.0',
    });
    expect(parsePluginSource('demo/body')).toMatchObject({ tag: undefined });
    expect(() => parsePluginSource('https://evil.example/demo/body')).toThrow('INVALID_SOURCE');
    const manifest = await fixture();
    const files = new Map([
      ['manifest.json', Buffer.from(JSON.stringify(manifest))],
      ['ui/index.html', Buffer.from('hello')],
      ['context/schema.json', Buffer.from('{}')],
    ]);
    const checksums = Object.fromEntries(
      [...files].map(([path, bytes]) => [
        path,
        { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length },
      ]),
    );
    files.set('checksums.json', Buffer.from(JSON.stringify(checksums)));
    expect(validatePluginPackage(files, '1.0.0').id).toBe('demo.body');
    expect(() => validatePluginPackage(files, '2.0.0')).toThrow('VERSION_MISMATCH');
    files.set('ui/index.html', Buffer.from('tampered'));
    expect(() => validatePluginPackage(files, '1.0.0')).toThrow('CHECKSUM_MISMATCH');
  });
  it('prefixes tool names, rejects collisions and limits, removes tools on disable', async () => {
    const { z } = await import('zod');
    const { PluginToolRegistry } = await import('../plugins/plugin-tool-registry');
    const registry = new PluginToolRegistry();
    const manifest = await fixture();
    const tool = {
      name: 'plugin.demo.body.summary',
      description: 'summary',
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      effect: 'read' as const,
      requiredScope: 'knowledge:read',
      timeoutMs: 1000,
      idempotency: 'none' as const,
      execute: async () => ({}),
    };
    registry.register(manifest, 1, () => 1, [tool]);
    expect(registry.list()).toEqual(['plugin_demo_body_summary']);
    expect(() => registry.register(manifest, 1, () => 1, [tool])).toThrow('DUPLICATE_TOOL');
    expect(() => registry.register(manifest, 1, () => 1, Array(11).fill(tool))).toThrow(
      'TOOL_LIMIT',
    );
    expect(() =>
      new PluginToolRegistry().register(manifest, 1, () => 1, [{ ...tool, name: 'other_tool' }]),
    ).toThrow('NOT_DECLARED');
    registry.unregister('demo.body');
    expect(registry.list()).toEqual([]);
  });
});

describe('plugin lifecycle teardown', () => {
  it('revokes tools and releases providers on disable while retaining installation and data', async () => {
    const { PluginRuntimeSupervisor } = await import('../plugins/plugin-runtime-supervisor');
    const { PluginRegistry } = await import('../plugins/plugin-registry');
    const { PluginToolRegistry } = await import('../plugins/plugin-tool-registry');
    const { PluginInstaller } = await import('../plugins/plugin-installer');
    const { vi } = await import('vitest');
    const db = {
      execute: vi.fn(async () => ({})),
      writeTransaction: vi.fn(async (work: (tx: unknown) => unknown) => work(db)),
    };
    const registry = new PluginRegistry(db as never);
    const tools = new PluginToolRegistry();
    const dispose = vi.fn(async () => {});
    const host = {
      start: async () => ({ tools: [], dispose }),
      removeCode: vi.fn(async () => {}),
      deleteData: vi.fn(async () => {}),
      setSourceDisabled: vi.fn(async () => {}),
    };
    const supervisor = new PluginRuntimeSupervisor(
      registry,
      tools,
      new PluginInstaller('/unused'),
      host,
    );
    const record = {
      manifest: { id: 'demo.body', context: { datasets: [] }, capabilities: { exports: [] } },
      state: 'disabled',
      generation: 1,
      repository: 'https://github.com/demo/body',
      codeDirectory: '/unused/demo.body/1.0.0',
    };
    registry.installations.set('demo.body', record as never);
    await supervisor.enable('demo.body');
    expect(registry.installations.get('demo.body')?.state).toBe('enabled');
    await supervisor.disable('demo.body');
    expect(dispose).toHaveBeenCalledOnce();
    expect(registry.installations.get('demo.body')?.state).toBe('disabled');
    expect(host.deleteData).not.toHaveBeenCalled();
    expect(host.removeCode).not.toHaveBeenCalled();
    await supervisor.uninstall('demo.body');
    expect(host.removeCode).toHaveBeenCalledOnce();
    expect(registry.installations.has('demo.body')).toBe(false);
    expect(host.deleteData).not.toHaveBeenCalled();
    await supervisor.deleteData('demo.body');
    expect(host.deleteData).toHaveBeenCalledOnce();
  });
});

describe('plugin archive extraction', () => {
  it('accepts a snapshot root and rejects traversal, symlinks and corrupt tar headers', async () => {
    const { gzipSync } = await import('node:zlib');
    const { unpackPluginArchive } = await import('../plugins/plugin-installer');
    function archive(name: string, type = '0') {
      const header = Buffer.alloc(512);
      header.write(name, 0, 100, 'utf8');
      header.write('00000000002\0', 124, 12, 'ascii');
      header.fill(32, 148, 156);
      header.write(type, 156, 1, 'ascii');
      const sum = header.reduce((total, byte) => total + byte, 0);
      header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
      return gzipSync(
        Buffer.concat([header, Buffer.from('{}'), Buffer.alloc(510), Buffer.alloc(1024)]),
      );
    }
    expect(
      unpackPluginArchive(archive('demo-body/manifest.json')).get('manifest.json')?.toString(),
    ).toBe('{}');
    expect(() => unpackPluginArchive(archive('../manifest.json'))).toThrow('INVALID_PATH');
    expect(() => unpackPluginArchive(archive('/manifest.json'))).toThrow('INVALID_PATH');
    expect(() => unpackPluginArchive(archive('manifest.json', '2'))).toThrow(
      'UNSUPPORTED_ARCHIVE_ENTRY',
    );
    const { gunzipSync } = await import('node:zlib');
    const corrupted = gunzipSync(archive('manifest.json'));
    corrupted[0]++;
    expect(() => unpackPluginArchive(gzipSync(corrupted))).toThrow('INVALID_ARCHIVE');
  });
});
