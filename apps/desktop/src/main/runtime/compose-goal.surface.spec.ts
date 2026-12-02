import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Goal desktop runtime composer surface.
 * 目标 desktop runtime composer 表面契约。
 *
 * Locks the Step 4 wiring: apps/desktop/src/main/main.ts must compose goal
 * through the runtime composer and must no longer reference the retired
 * `createGoalElectronModule` transport factory or the `@memoflow/goal/electron`
 * seam. The composer must only touch the narrow seams the plan allows.
 *
 * 锁定 Step 4 接线：apps/desktop/src/main/main.ts 必须通过 runtime composer 组装目标，
 * 且不再引用已退役的 `createGoalElectronModule` transport 工厂或
 * `@memoflow/goal/electron` seam。composer 只允许接触计划允许的窄 seam。
 */
describe('goal desktop runtime composer surface', () => {
  const dir = resolve(__dirname, '..');
  const main = readFileSync(resolve(dir, 'main.ts'), 'utf8');
  const composer = readFileSync(resolve(__dirname, 'compose-goal.ts'), 'utf8');

  it('main.ts reuses owner read instances across Goal core, Goal Workspace and Goal Knowledge transports', () => {
    expect(main).toContain("from './runtime/compose-goal'");
    expect(main).toContain('const taskGoalContextReadPort = new PowerSyncTaskBindingReadPort(db);');
    expect(main).toContain('const relationRepository = new PowerSyncRelationRepository(db);');
    expect(main).toContain('const goalKnowledgeService = new GoalKnowledgeService(');
    expect(main).toMatch(/taskBindingReadPort:\s*taskGoalContextReadPort/);
    expect(main).toMatch(/taskContextReadPort:\s*taskGoalContextReadPort/);
    expect(main).toMatch(/knowledgeRelationReadPort:\s*goalKnowledgeService/);
    expect(main).toContain('createGoalKnowledgeElectronModule({');
    expect(main).toContain('service: goalKnowledgeService');
    expect(main).toContain('createGoalWorkspaceElectronModule({');
    expect(main).toContain('port: goalWorkspaceService');
    expect(main).toContain('.register(goalComposed.module)');
    expect(main).toContain('.register(goalWorkspaceElectronModule)');
  });

  it('main.ts no longer references createGoalElectronModule or the goal/electron seam', () => {
    expect(main).not.toMatch(/\bcreateGoalElectronModule\b/);
    expect(main).not.toContain("from '@memoflow/goal/electron'");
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
    const goalFacade = createGoalCapabilityFacade(
      { getGoal: async () => goal as never },
      'profile-1',
      new Set(['goal-1']),
    );
    const knowledgeFacade = createKnowledgeCapabilityFacade(
      { readNote: async () => note as never },
      new Set(['training.md']),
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
    expect(catalog.list()).toHaveLength(3);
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
    ).resolves.toMatchObject({ contentMarkdown: '# Training' });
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
