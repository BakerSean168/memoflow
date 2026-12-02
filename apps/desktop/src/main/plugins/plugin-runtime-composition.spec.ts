import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { PluginManifestSchema, type PluginManifest } from '@memoflow/plugin-contracts';
import { PluginRegistry, type PluginInstallation } from './plugin-registry';
import { PluginToolRegistry } from './plugin-tool-registry';
import { DesktopPluginHost } from './plugin-host';
import { composePlugins } from '../runtime/compose-plugins';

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
const note = {
  relativePath: 'training.md',
  knowledgeDocumentId: null,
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
        knowledge: { readNote: async () => note as never },
      },
    });
    expect(composed.module.name).toBe('plugins');

    const capabilities = composed.createCapabilityProxy(record, {
      identityId: 'profile-1',
      selectedGoalIds: new Set(['goal-1']),
      selectedKnowledgePaths: new Set(['training.md']),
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
    ).resolves.toMatchObject({ contentMarkdown: '# Training' });

    const handle = capabilities.require('memoflow.task.propose');
    record.generation++;
    await expect(handle({} as never)).rejects.toMatchObject({ code: 'STALE_HANDLE' });

    record.state = 'disabled';
    record.generation++;
    expect(() => capabilities.require('memoflow.task.propose')).toThrow(
      expect.objectContaining({ code: 'STALE_HANDLE' }),
    );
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
