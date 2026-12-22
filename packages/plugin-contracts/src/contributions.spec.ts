import { describe, expect, it } from 'vitest';
import {
  PLUGIN_API_VERSION,
  PLUGIN_CONTRIBUTION_CONTRACT_VERSION,
  PluginManifestSchema,
} from './index';
import {
  dataPluginManifest,
  rejectedPluginManifests,
  uiPluginManifest,
} from '../fixtures/plugin-packages';

describe('versioned context and memory contributions', () => {
  it('accepts the existing UI package fixture and keeps legacy defaults', () => {
    const manifest = PluginManifestSchema.parse(uiPluginManifest);
    expect(PLUGIN_API_VERSION).toBe('1.2.0');
    expect(PLUGIN_CONTRIBUTION_CONTRACT_VERSION).toBe(1);
    expect(manifest.ui).toEqual({ entry: 'ui/index.html', bridge: 1 });
    expect(manifest.contributes.contextSources).toEqual([]);
    expect(manifest.contributes.memory).toEqual([]);
    expect(manifest.contributes.pages).toHaveLength(1);
  });

  it('accepts a no-UI data package with versioned host-only declarations', () => {
    const manifest = PluginManifestSchema.parse(dataPluginManifest);
    expect(manifest.ui).toBeUndefined();
    expect(manifest.contributes.pages).toEqual([]);
    expect(manifest.contributes.contextSources).toEqual([
      expect.objectContaining({
        id: 'demo.data.notes',
        contractVersion: 1,
        visibility: 'host',
        operations: {
          search: expect.objectContaining({ export: 'plugin.demo.data.notes.search' }),
          get: expect.objectContaining({ export: 'plugin.demo.data.notes.get' }),
        },
      }),
    ]);
    expect(manifest.contributes.memory[0]).toMatchObject({
      id: 'demo.data.memory',
      contractVersion: 1,
      visibility: 'host',
      operations: {
        search: { export: 'plugin.demo.data.memory.search' },
        get: { export: 'plugin.demo.data.memory.get' },
        remember: { export: 'plugin.demo.data.memory.remember' },
      },
    });
  });

  it('only accepts source identifiers and display names usable in the memory catalog', () => {
    const manifest = structuredClone(dataPluginManifest);
    const source = manifest.contributes.memory[0]!;
    for (const id of ['demo.data.test_memory', 'demo.data.a..b', 'demo.data.' + 'a'.repeat(111)]) {
      source.id = id;
      expect(PluginManifestSchema.safeParse(manifest).success).toBe(false);
    }
    source.id = 'demo.data.' + 'a'.repeat(110);
    expect(PluginManifestSchema.safeParse(manifest).success).toBe(true);
    source.displayName = '   ';
    expect(PluginManifestSchema.safeParse(manifest).success).toBe(false);
  });

  it('allows a read-only memory source without remember', () => {
    const readOnly = structuredClone(dataPluginManifest);
    delete (readOnly.contributes.memory[0].operations as { remember?: unknown }).remember;
    const manifest = PluginManifestSchema.parse(readOnly);
    expect(manifest.contributes.memory[0]?.operations.remember).toBeUndefined();
    expect(manifest.contributes.memory[0]?.operations.search).toBeDefined();
  });

  it('keeps memory and context contributions host-only so their exports cannot be public tools', () => {
    const manifest = PluginManifestSchema.parse(dataPluginManifest);
    const contributions = [...manifest.contributes.contextSources, ...manifest.contributes.memory];
    expect(contributions.length).toBeGreaterThan(0);
    for (const contribution of contributions) expect(contribution.visibility).toBe('host');

    // The contract has no public/agent scope: a non-host visibility is rejected.
    const publicVisibility = structuredClone(dataPluginManifest);
    (publicVisibility.contributes.memory[0] as { visibility: string }).visibility = 'agent';
    expect(PluginManifestSchema.safeParse(publicVisibility).success).toBe(false);

    // Every memory operation maps to a declared export, so host-only marking is exact.
    const declaredExports = new Set(manifest.capabilities.exports);
    for (const operation of Object.values(manifest.contributes.memory[0]!.operations)) {
      if (operation) expect(declaredExports.has(operation.export)).toBe(true);
    }
  });

  it.each(Object.keys(rejectedPluginManifests))(
    'rejects the %s sample without accepting undeclared or conflicting mappings',
    (name) => {
      const result = PluginManifestSchema.safeParse(rejectedPluginManifests[name]);
      expect(result.success).toBe(false);
    },
  );

  it('reports the specific namespace, declaration, version and mapping conflicts', () => {
    const message = (name: string) => {
      const result = PluginManifestSchema.safeParse(rejectedPluginManifests[name]);
      expect(result.success).toBe(false);
      return result.error?.issues.map((issue) => issue.message).join('\n') ?? '';
    };
    expect(message('duplicateContributionId')).toContain('Duplicate contribution id');
    expect(message('foreignContributionId')).toContain('plugin namespace');
    expect(message('foreignExport')).toContain('belong to this plugin');
    expect(message('undeclaredExport')).toContain('declared export');
    expect(message('incompatibleContractVersion')).toContain('Invalid input');
    expect(message('readWriteMappingConflict')).toContain('Conflicting contribution operation');
    expect(message('crossContributionMappingConflict')).toContain(
      'Conflicting contribution operation',
    );
    expect(message('missingReadOperation')).toContain('search or get');
    expect(message('pagesWithoutUi')).toContain('Pages require a UI entry');
    expect(message('inlineShellOrSecret')).toContain('Unrecognized key');
    expect(message('autoGrantedMemory')).toContain('Unrecognized key');
  });
});
