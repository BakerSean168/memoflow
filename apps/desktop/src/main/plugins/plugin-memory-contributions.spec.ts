import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { PluginManifestSchema, type PluginManifest } from '@memoflow/plugin-contracts';
import { dataPluginManifest } from '@memoflow/plugin-contracts/fixtures/plugin-packages';
import { registerContextTools } from './plugin-mcp-aggregation';
import { createPluginMemorySourceManager } from './plugin-memory-contributions';
import { createPluginMemoryAuthorizationStore } from './plugin-memory-authorization.fixture';
import { PluginRegistry, type PluginInstallation } from './plugin-registry';
import { PluginToolRegistry, type PluginTool } from './plugin-tool-registry';

/**
 * M04 (#1641) isolation: contribution exports are host-only. Agent MCP, cards,
 * plugin UI invoke and generic context_search/get must never reach them, and
 * only an explicit host authorization for the exact consent signature makes a
 * contribution an available source.
 */

function memoryDb() {
  const db = {
    getAll: async <T>() => [] as T[],
    execute: vi.fn(async () => ({})),
    writeTransaction: async <T>(work: (tx: unknown) => Promise<T>) => work(db),
  };
  return db;
}

/** Same declaration shape for any id: no host branch per plugin. */
function manifestFor(id: string): PluginManifest {
  const raw = JSON.parse(
    JSON.stringify(dataPluginManifest).replaceAll('demo.data', id),
  ) as typeof dataPluginManifest;
  raw.publisher = { id: id.split('.')[0]! };
  raw.capabilities.exports.push(`plugin.${id}.summary`);
  return PluginManifestSchema.parse(raw);
}

interface Harness {
  registry: PluginRegistry;
  tools: PluginToolRegistry;
  authorization: ReturnType<typeof createPluginMemoryAuthorizationStore>;
  manager: ReturnType<typeof createPluginMemorySourceManager>;
  installations: Map<string, PluginInstallation>;
  executions: Map<string, ReturnType<typeof vi.fn>>;
  invalidate: (pluginId: string) => void;
  setExecute: (capability: string, execute: PluginTool['execute']) => void;
}

function harness(
  ids: readonly string[],
  customize?: (manifests: Map<string, PluginManifest>) => void,
): Harness {
  const registry = new PluginRegistry(memoryDb() as never);
  const tools = new PluginToolRegistry();
  // Same wiring as composePlugins: legacy grants fallback stays in place.
  tools.setExportGrantGate((pluginId, capability) =>
    registry.grantedExports(pluginId).has(capability),
  );
  const authorization = createPluginMemoryAuthorizationStore();
  const installations = new Map<string, PluginInstallation>();
  const executions = new Map<string, ReturnType<typeof vi.fn>>();
  const overrides = new Map<string, PluginTool['execute']>();
  const manifests = new Map(ids.map((id) => [id, manifestFor(id)]));
  customize?.(manifests);

  for (const id of ids) {
    const manifest = manifests.get(id) ?? manifestFor(id);
    const installation: PluginInstallation = {
      installationId: `${id}-install`,
      manifest,
      repository: `https://github.com/${id.replace('.', '/')}`,
      codeDirectory: `/tmp/${id}`,
      state: 'enabled',
      generation: 1,
    };
    installations.set(id, installation);
    registry.installations.set(id, installation);
    const pluginTools: PluginTool[] = manifest.capabilities.exports.map((name) => {
      const execute = vi.fn(async (input: unknown) => {
        const override = overrides.get(name);
        if (override) return override(input, new AbortController().signal);
        if (name.endsWith('.memory.remember')) return { status: 'saved', revision: 'r2' };
        if (name.endsWith('.summary')) return { ok: true };
        const probe = (input as { probe?: boolean; limit?: number } | null)?.probe === true;
        return {
          status: 'ok',
          revision: 'r1',
          items: probe ? [] : [{ id: 'item-1', text: `hello from ${id}`, truncated: false }],
        };
      });
      executions.set(name, execute);
      return {
        name,
        description: name,
        inputSchema: z.record(z.string(), z.unknown()),
        outputSchema: z.unknown(),
        effect: name.endsWith('.memory.remember') ? 'write' : 'read',
        requiredScope: name.endsWith('.memory.remember') ? 'plugin:write' : 'plugin:read',
        timeoutMs: 5_000,
        idempotency: 'none',
        execute,
      } satisfies PluginTool;
    });
    tools.register(manifest, installation.generation, () => installation.generation, pluginTools);
  }

  let invalidationListener: ((pluginId: string) => void) | undefined;
  const manager = createPluginMemorySourceManager({
    registry,
    tools,
    authorization,
    supervisor: {
      addInvalidationListener: (listener) => {
        invalidationListener = listener;
        return () => {
          invalidationListener = undefined;
        };
      },
    },
  });
  return {
    registry,
    tools,
    authorization,
    manager,
    installations,
    executions,
    invalidate: (pluginId) => invalidationListener?.(pluginId),
    setExecute: (capability, execute) => overrides.set(capability, execute),
  };
}

function grantAll(h: Harness, id: string, access: 'read' | 'read_write') {
  const manifest = h.installations.get(id)!.manifest;
  for (const contribution of manifest.contributes.contextSources) {
    h.authorization.grant(id, contribution, access);
  }
  for (const contribution of manifest.contributes.memory) {
    h.authorization.grant(id, contribution, access);
  }
}

const signal = () => new AbortController().signal;

describe('plugin memory contribution discovery and authorization', () => {
  it('discovers two fixture plugins with no host branch; disabling one keeps the other', async () => {
    const h = harness(['demo.data', 'acme.notes']);
    // Legacy plugin_grants fallback grants every declared export, yet that is
    // not memory consent: nothing is available before explicit authorization.
    expect(h.registry.grantedExports('demo.data').has('plugin.demo.data.memory.remember')).toBe(
      true,
    );
    expect(h.manager.discover().every((entry) => !entry.available)).toBe(true);
    expect(h.manager.sources()).toEqual([]);

    grantAll(h, 'demo.data', 'read_write');
    grantAll(h, 'acme.notes', 'read');
    const discovered = h.manager.discover();
    expect(discovered.map((entry) => entry.contributionId).sort()).toEqual([
      'acme.notes.memory',
      'acme.notes.notes',
      'demo.data.memory',
      'demo.data.notes',
    ]);
    expect(discovered.every((entry) => entry.available)).toBe(true);
    // Read grant exposes no remember; context sources stay read-only even
    // under a read_write grant.
    const acmeMemory = discovered.find((entry) => entry.contributionId === 'acme.notes.memory')!;
    expect(acmeMemory.capabilities).toEqual({ search: true, get: true });
    const demoNotes = discovered.find((entry) => entry.contributionId === 'demo.data.notes')!;
    expect(demoNotes.authorization).toBe('read');
    expect(demoNotes.capabilities.remember).toBeUndefined();
    const demoMemory = discovered.find((entry) => entry.contributionId === 'demo.data.memory')!;
    expect(demoMemory.capabilities).toEqual({ search: true, get: true, remember: true });

    // Disable one plugin the way the supervisor does; the other stays usable.
    const demo = h.installations.get('demo.data')!;
    demo.state = 'disabled';
    demo.generation += 1;
    h.tools.unregister('demo.data');
    h.invalidate('demo.data');
    expect(
      h.manager
        .sources()
        .map((source) => source.descriptor.sourceId)
        .sort(),
    ).toEqual(['acme.notes.memory', 'acme.notes.notes']);
    const acme = h.manager
      .sources()
      .find((source) => source.descriptor.sourceId === 'acme.notes.memory')!;
    const provider = await acme.open('acme.notes.memory', signal());
    await expect(
      provider.search!({ signal: signal(), query: 'hello', limit: 5, maxChars: 100 }),
    ).resolves.toMatchObject({ status: 'ok', revision: 'r1' });
    await h.manager.dispose();
  });

  it('lists unauthorized binding sources as selectable only and denies actual calls', async () => {
    const h = harness(['demo.data']);
    expect(h.manager.sources()).toEqual([]);
    const bindable = h.manager.bindingSources();
    expect(bindable.map((source) => source.descriptor.sourceId).sort()).toEqual([
      'demo.data.memory',
      'demo.data.notes',
    ]);
    const context = {
      profileId: 'p_aaaaaaaaaaaaaaaaaaaaaaaa',
      identityId: 'owner-a',
      agentInstanceId: 'work',
      signal: signal(),
    };
    const memory = bindable.find((source) => source.descriptor.sourceId === 'demo.data.memory')!;
    // Selection advertises the declaration the user consents to, not a grant.
    expect(memory.descriptor.capabilities).toEqual({ search: true, get: true, remember: true });
    await expect(memory.select!(context)).resolves.toEqual({
      status: 'ok',
      destinationRef: 'demo.data.memory',
      displayName: 'Demo memory',
      access: 'read_write',
    });
    const notes = bindable.find((source) => source.descriptor.sourceId === 'demo.data.notes')!;
    await expect(notes.select!(context)).resolves.toMatchObject({
      status: 'ok',
      destinationRef: 'demo.data.notes',
      access: 'read',
    });

    const provider = await memory.open('demo.data.memory', signal());
    await expect(provider.probe(signal())).resolves.toEqual({ status: 'unauthorized' });
    await expect(
      provider.search!({ signal: signal(), query: 'hello', limit: 5, maxChars: 100 }),
    ).resolves.toEqual({ status: 'unauthorized' });
    await expect(
      provider.get!({ signal: signal(), itemId: 'item-1', limit: 5, maxChars: 100 }),
    ).resolves.toEqual({ status: 'unauthorized' });
    await expect(
      provider.remember!({
        signal: signal(),
        text: 'nope',
        expectedRevision: 'r1',
        draftId: 'draft-1',
      }),
    ).resolves.toEqual({ status: 'unauthorized' });
    expect(h.executions.get('plugin.demo.data.memory.search')).not.toHaveBeenCalled();
    expect(h.executions.get('plugin.demo.data.memory.get')).not.toHaveBeenCalled();
    expect(h.executions.get('plugin.demo.data.memory.remember')).not.toHaveBeenCalled();

    // sources() keeps its authorized-only semantics after an explicit grant.
    grantAll(h, 'demo.data', 'read');
    expect(
      h.manager
        .sources()
        .map((source) => source.descriptor.sourceId)
        .sort(),
    ).toEqual(['demo.data.memory', 'demo.data.notes']);
    expect(
      h.manager.sources().find((source) => source.descriptor.sourceId === 'demo.data.memory')!
        .descriptor.capabilities,
    ).toEqual({ search: true, get: true });
    expect(
      h.manager
        .bindingSources()
        .find((source) => source.descriptor.sourceId === 'demo.data.memory')!.descriptor
        .capabilities,
    ).toEqual({ search: true, get: true, remember: true });
    await h.manager.dispose();
  });

  it('excludes overlapping plugin namespaces that declare the same contribution id', async () => {
    const h = harness(['acme.one', 'acme.one.shared'], (manifests) => {
      const manifest = structuredClone(manifests.get('acme.one')!);
      manifest.contributes.memory[0]!.id = 'acme.one.shared.memory';
      manifests.set('acme.one', PluginManifestSchema.parse(manifest));
    });
    grantAll(h, 'acme.one', 'read_write');
    grantAll(h, 'acme.one.shared', 'read_write');

    expect(
      h.manager
        .discover()
        .map((entry) => entry.contributionId)
        .sort(),
    ).toEqual(['acme.one.notes', 'acme.one.shared.notes']);
    expect(
      h.manager
        .sources()
        .map((source) => source.descriptor.sourceId)
        .sort(),
    ).toEqual(['acme.one.notes', 'acme.one.shared.notes']);
    expect(
      h.manager
        .bindingSources()
        .map((source) => source.descriptor.sourceId)
        .sort(),
    ).toEqual(['acme.one.notes', 'acme.one.shared.notes']);
    await h.manager.dispose();
  });

  it('drops malformed declarations and malformed export returns from the usable catalog', async () => {
    const h = harness(['demo.data', 'acme.notes'], (manifests) => {
      const malformed = structuredClone(manifests.get('acme.notes')!);
      malformed.contributes.memory[0]!.displayName = '';
      manifests.set('acme.notes', malformed as PluginManifest);
    });
    grantAll(h, 'demo.data', 'read_write');
    grantAll(h, 'acme.notes', 'read_write');

    expect(h.manager.discover().map((entry) => entry.contributionId)).not.toContain(
      'acme.notes.memory',
    );
    expect(h.manager.sources().map((source) => source.descriptor.sourceId)).not.toContain(
      'acme.notes.memory',
    );

    h.setExecute('plugin.demo.data.memory.search', async () => ({
      status: 'ok',
      revision: 'r1',
      items: [{ id: 'item-1', text: '   ', truncated: false }],
    }));
    const source = h.manager
      .sources()
      .find((candidate) => candidate.descriptor.sourceId === 'demo.data.memory')!;
    const provider = await source.open('demo.data.memory', signal());
    await expect(
      provider.search!({ signal: signal(), query: 'x', limit: 5, maxChars: 100 }),
    ).resolves.toEqual({ status: 'failed' });
    expect(h.executions.get('plugin.demo.data.memory.search')).toHaveBeenCalledTimes(1);
    await h.manager.dispose();
  });

  it('host adapter searches, reads and remembers only under read_write authorization', async () => {
    const h = harness(['demo.data']);
    grantAll(h, 'demo.data', 'read_write');
    const source = h.manager
      .sources()
      .find((candidate) => candidate.descriptor.sourceId === 'demo.data.memory')!;
    const provider = await source.open('demo.data.memory', signal());
    await expect(provider.probe(signal())).resolves.toMatchObject({
      status: 'ok',
      capabilities: { search: true, get: true, remember: true },
    });
    await expect(
      provider.get!({ signal: signal(), itemId: 'item-1', limit: 5, maxChars: 100 }),
    ).resolves.toMatchObject({ status: 'ok', items: [{ id: 'item-1' }] });
    await expect(
      provider.remember!({
        signal: signal(),
        text: 'remember this',
        expectedRevision: 'r1',
        draftId: 'draft-1',
      }),
    ).resolves.toEqual({ status: 'saved', revision: 'r2' });
    expect(h.executions.get('plugin.demo.data.memory.remember')).toHaveBeenCalledTimes(1);

    // A read grant drops the write face entirely.
    grantAll(h, 'demo.data', 'read');
    const readSource = h.manager
      .sources()
      .find((candidate) => candidate.descriptor.sourceId === 'demo.data.memory')!;
    const readProvider = await readSource.open('demo.data.memory', signal());
    expect(readProvider.remember).toBeUndefined();
    await h.manager.dispose();
  });

  it('an update that widens the declaration cannot reuse the previous consent', async () => {
    const h = harness(['demo.data']);
    grantAll(h, 'demo.data', 'read_write');
    expect(h.manager.sources()).toHaveLength(2);

    // Update: same contribution id, but the remember export moves. The old
    // consent signature no longer matches, so the source closes.
    const installation = h.installations.get('demo.data')!;
    const updated = structuredClone(installation.manifest);
    updated.version = '1.1.0';
    updated.capabilities.exports.push('plugin.demo.data.memory.remember-v2');
    updated.contributes.memory[0]!.operations.remember = {
      export: 'plugin.demo.data.memory.remember-v2',
    };
    installation.manifest = PluginManifestSchema.parse(updated);
    installation.generation += 1;
    h.tools.unregister('demo.data');
    h.invalidate('demo.data');

    const discovered = h.manager.discover();
    const memory = discovered.find((entry) => entry.contributionId === 'demo.data.memory')!;
    expect(memory.available).toBe(false);
    expect(memory.authorization).toBeUndefined();
    expect(h.manager.sources().map((source) => source.descriptor.sourceId)).not.toContain(
      'demo.data.memory',
    );
    await h.manager.dispose();
  });

  it('lists unauthorized binding sources as selectable only and denies actual calls', async () => {
    const h = harness(['demo.data']);
    expect(h.manager.sources()).toEqual([]);
    const bindable = h.manager.bindingSources();
    expect(bindable.map((source) => source.descriptor.sourceId).sort()).toEqual([
      'demo.data.memory',
      'demo.data.notes',
    ]);
    const context = {
      profileId: 'p_aaaaaaaaaaaaaaaaaaaaaaaa',
      identityId: 'owner-a',
      agentInstanceId: 'work',
      signal: signal(),
    };
    const memory = bindable.find((source) => source.descriptor.sourceId === 'demo.data.memory')!;
    // Selection advertises the declaration the user consents to, not a grant.
    expect(memory.descriptor.capabilities).toEqual({ search: true, get: true, remember: true });
    await expect(memory.select!(context)).resolves.toEqual({
      status: 'ok',
      destinationRef: 'demo.data.memory',
      displayName: 'Demo memory',
      access: 'read_write',
    });
    const notes = bindable.find((source) => source.descriptor.sourceId === 'demo.data.notes')!;
    await expect(notes.select!(context)).resolves.toMatchObject({
      status: 'ok',
      destinationRef: 'demo.data.notes',
      access: 'read',
    });

    const provider = await memory.open('demo.data.memory', signal());
    await expect(provider.probe(signal())).resolves.toEqual({ status: 'unauthorized' });
    await expect(
      provider.search!({ signal: signal(), query: 'hello', limit: 5, maxChars: 100 }),
    ).resolves.toEqual({ status: 'unauthorized' });
    await expect(
      provider.get!({ signal: signal(), itemId: 'item-1', limit: 5, maxChars: 100 }),
    ).resolves.toEqual({ status: 'unauthorized' });
    await expect(
      provider.remember!({
        signal: signal(),
        text: 'nope',
        expectedRevision: 'r1',
        draftId: 'draft-1',
      }),
    ).resolves.toEqual({ status: 'unauthorized' });
    expect(h.executions.get('plugin.demo.data.memory.search')).not.toHaveBeenCalled();
    expect(h.executions.get('plugin.demo.data.memory.get')).not.toHaveBeenCalled();
    expect(h.executions.get('plugin.demo.data.memory.remember')).not.toHaveBeenCalled();

    // sources() keeps its authorized-only semantics after an explicit grant.
    grantAll(h, 'demo.data', 'read');
    expect(
      h.manager
        .sources()
        .map((source) => source.descriptor.sourceId)
        .sort(),
    ).toEqual(['demo.data.memory', 'demo.data.notes']);
    expect(
      h.manager.sources().find((source) => source.descriptor.sourceId === 'demo.data.memory')!
        .descriptor.capabilities,
    ).toEqual({ search: true, get: true });
    expect(
      h.manager
        .bindingSources()
        .find((source) => source.descriptor.sourceId === 'demo.data.memory')!.descriptor
        .capabilities,
    ).toEqual({ search: true, get: true, remember: true });
    await h.manager.dispose();
  });

  it('excludes overlapping plugin namespaces that declare the same contribution id', async () => {
    const h = harness(['acme.one', 'acme.one.shared'], (manifests) => {
      const manifest = structuredClone(manifests.get('acme.one')!);
      manifest.contributes.memory[0]!.id = 'acme.one.shared.memory';
      manifests.set('acme.one', PluginManifestSchema.parse(manifest));
    });
    grantAll(h, 'acme.one', 'read_write');
    grantAll(h, 'acme.one.shared', 'read_write');

    expect(
      h.manager
        .discover()
        .map((entry) => entry.contributionId)
        .sort(),
    ).toEqual(['acme.one.notes', 'acme.one.shared.notes']);
    expect(
      h.manager
        .sources()
        .map((source) => source.descriptor.sourceId)
        .sort(),
    ).toEqual(['acme.one.notes', 'acme.one.shared.notes']);
    expect(
      h.manager
        .bindingSources()
        .map((source) => source.descriptor.sourceId)
        .sort(),
    ).toEqual(['acme.one.notes', 'acme.one.shared.notes']);
    await h.manager.dispose();
  });

  it('rejects foreign-export declarations and ambiguous read effects', async () => {
    const h = harness(['demo.data', 'acme.notes']);
    grantAll(h, 'demo.data', 'read_write');
    grantAll(h, 'acme.notes', 'read_write');
    // Cross-plugin mapping: acme tries to route memory through demo's export.
    const acme = h.installations.get('acme.notes')!;
    const foreign = structuredClone(acme.manifest);
    foreign.contributes.memory[0]!.operations.search = {
      export: 'plugin.demo.data.memory.search',
    };
    acme.manifest = foreign as PluginManifest;
    expect(h.manager.discover().map((entry) => entry.contributionId)).not.toContain(
      'acme.notes.memory',
    );

    // Direct host-only invocation with the wrong owner is closed too.
    await expect(
      h.tools.invokeHostOnly(
        'plugin.demo.data.memory.remember',
        { text: 'x' },
        { ownerPluginId: 'acme.notes', effect: 'write', signal: signal() },
      ),
    ).rejects.toThrow('UNAVAILABLE');
    expect(h.executions.get('plugin.demo.data.memory.remember')).not.toHaveBeenCalled();
    await h.manager.dispose();
  });
});

describe('host-only exports stay off every non-host face', () => {
  it('Agent MCP, cards and plugin UI invoke cannot call host-only read or write exports', async () => {
    const h = harness(['demo.data']);
    grantAll(h, 'demo.data', 'read_write');

    // Agent MCP registration skips host-only exports; the ordinary tool stays.
    const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
    h.tools.registerTools(
      {
        registerTool: (name: string, _config: unknown, handler: never) =>
          handlers.set(name, handler),
      } as never,
      {
        authorize: async () => {},
        signal: signal(),
        track: async <T>(work: () => Promise<T>) => work(),
      } as never,
    );
    expect([...handlers.keys()]).toEqual(['plugin_demo_data_summary']);
    await expect(handlers.get('plugin_demo_data_summary')!({})).resolves.toMatchObject({
      content: [{ type: 'text', text: '{"ok":true}' }],
    });

    // Card face (invokeRead) and owning-plugin UI invoke are both closed,
    // including the plugin calling its own remember export to skip confirmation.
    await expect(h.tools.invokeRead('plugin.demo.data.memory.search', {})).rejects.toThrow(
      'UNAVAILABLE',
    );
    await expect(
      h.tools.invokeOwned('demo.data', 'plugin.demo.data.memory.remember', { text: 'x' }),
    ).rejects.toThrow('UNAVAILABLE');
    await expect(
      h.tools.invokeOwned('demo.data', 'plugin.demo.data.notes.get', {}),
    ).rejects.toThrow('UNAVAILABLE');
    expect(h.executions.get('plugin.demo.data.memory.search')).not.toHaveBeenCalled();
    expect(h.executions.get('plugin.demo.data.memory.remember')).not.toHaveBeenCalled();
    expect(h.executions.get('plugin.demo.data.notes.get')).not.toHaveBeenCalled();
    await h.manager.dispose();
  });

  it('generic context_search/context_get cannot reach a memory contribution as a dataset', async () => {
    const h = harness(['demo.data']);
    grantAll(h, 'demo.data', 'read_write');
    const handlers = new Map<string, (input: Record<string, unknown>) => Promise<unknown>>();
    const service = {
      search: vi.fn(async () => []),
      get: vi.fn(async () => ({ datasetId: 'demo.data.memory', content: 'secret' })),
    };
    registerContextTools(
      {
        registerTool: (name: string, _config: unknown, handler: never) =>
          handlers.set(name, handler),
      } as never,
      { authorize: async () => {} } as never,
      service as never,
      () => h.registry.readableDatasets(),
    );
    // The declared notes dataset is legacy-readable; the private memory
    // contribution is not a dataset and never joins knowledge:read.
    expect(h.registry.readableDatasets()).toContain('demo.data.notes');
    expect(h.registry.readableDatasets()).not.toContain('demo.data.memory');
    await expect(
      handlers.get('context_search')!({ query: 'secret', datasetId: 'demo.data.memory', limit: 5 }),
    ).rejects.toThrow('NOT_AUTHORIZED');
    expect(service.search).not.toHaveBeenCalled();
    await expect(handlers.get('context_get')!({ path: 'memory.md' })).rejects.toThrow(
      'NOT_AUTHORIZED',
    );
    await h.manager.dispose();
  });
});

describe('revocation re-checks at async boundaries', () => {
  it('discards a late read result when memory authorization is revoked mid-flight', async () => {
    const h = harness(['demo.data']);
    grantAll(h, 'demo.data', 'read_write');
    let release!: (value: unknown) => void;
    h.setExecute(
      'plugin.demo.data.memory.search',
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const source = h.manager
      .sources()
      .find((candidate) => candidate.descriptor.sourceId === 'demo.data.memory')!;
    const provider = await source.open('demo.data.memory', signal());
    const pending = provider.search!({ signal: signal(), query: 'x', limit: 5, maxChars: 100 });
    // Let the export start, then revoke; the late value must be dropped.
    await vi.waitFor(() =>
      expect(h.executions.get('plugin.demo.data.memory.search')).toHaveBeenCalled(),
    );
    h.authorization.revoke('demo.data', 'demo.data.memory');
    release({
      status: 'ok',
      revision: 'r1',
      items: [{ id: 'item-1', text: 'late secret', truncated: false }],
    });
    await expect(pending).resolves.toEqual({ status: 'unauthorized' });
    expect(h.manager.sources().map((s) => s.descriptor.sourceId)).not.toContain('demo.data.memory');
    await h.manager.dispose();
  });

  it('discards a late read result when the export grant is revoked mid-flight', async () => {
    const h = harness(['demo.data']);
    grantAll(h, 'demo.data', 'read_write');
    let release!: (value: unknown) => void;
    h.setExecute(
      'plugin.demo.data.memory.get',
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const source = h.manager
      .sources()
      .find((candidate) => candidate.descriptor.sourceId === 'demo.data.memory')!;
    const provider = await source.open('demo.data.memory', signal());
    const pending = provider.get!({ signal: signal(), limit: 5, maxChars: 100 });
    await vi.waitFor(() =>
      expect(h.executions.get('plugin.demo.data.memory.get')).toHaveBeenCalled(),
    );
    const manifest = h.installations.get('demo.data')!.manifest;
    await h.registry.saveGrants('demo.data', {
      imports: [],
      exports: manifest.capabilities.exports.filter(
        (capability) => capability !== 'plugin.demo.data.memory.get',
      ),
    });
    release({
      status: 'ok',
      revision: 'r1',
      items: [{ id: 'item-1', text: 'late secret', truncated: false }],
    });
    await expect(pending).resolves.toEqual({ status: 'unauthorized' });
    await h.manager.dispose();
  });

  it('maps caller cancellation to a typed failure promptly', async () => {
    const h = harness(['demo.data']);
    grantAll(h, 'demo.data', 'read_write');
    h.setExecute('plugin.demo.data.memory.search', () => new Promise(() => {}));
    const source = h.manager
      .sources()
      .find((candidate) => candidate.descriptor.sourceId === 'demo.data.memory')!;
    const provider = await source.open('demo.data.memory', signal());
    const controller = new AbortController();
    const pending = provider.search!({
      signal: controller.signal,
      query: 'x',
      limit: 5,
      maxChars: 100,
    });
    await vi.waitFor(() =>
      expect(h.executions.get('plugin.demo.data.memory.search')).toHaveBeenCalled(),
    );
    controller.abort();
    await expect(pending).resolves.toEqual({ status: 'cancelled' });
    await h.manager.dispose();
  });
});

describe('scoped release of the contribution manager', () => {
  it('releases every subscription exactly once across repeated dispose calls', async () => {
    const h = harness(['demo.data']);
    grantAll(h, 'demo.data', 'read_write');
    expect(h.manager.lifecycleStats()).toMatchObject({ registered: 3, released: 0, active: 3 });
    await h.manager.dispose();
    expect(h.manager.lifecycleStats()).toEqual({
      registered: 3,
      released: 3,
      failed: 0,
      active: 0,
    });
    // A second dispose must not run the unsubscribers again: a repeated Profile
    // teardown cannot double-release a registry or supervisor subscription.
    await h.manager.dispose();
    expect(h.manager.lifecycleStats()).toMatchObject({ released: 3, failed: 0 });
    // Invalidation after release stays a no-op instead of resurrecting sources.
    h.invalidate('demo.data');
    expect(h.manager.sources()).toEqual([]);
  });

  it('keeps releasing the remaining subscriptions when one of them throws', async () => {
    const registry = new PluginRegistry(memoryDb() as never);
    const supervisorUnsubscribed = vi.fn();
    const manager = createPluginMemorySourceManager({
      registry: {
        installations: registry.installations,
        subscribeGrants: () => () => {
          throw new Error('UNSUBSCRIBE_FAILED');
        },
      },
      tools: new PluginToolRegistry(),
      supervisor: {
        addInvalidationListener: () => supervisorUnsubscribed,
      },
    });
    // Release reports the failure but still drains the other subscriptions, so
    // a broken registry seam cannot leak the supervisor listener.
    await expect(manager.dispose()).resolves.toBeUndefined();
    expect(manager.lifecycleStats()).toEqual({
      registered: 2,
      released: 1,
      failed: 1,
      active: 0,
    });
    expect(supervisorUnsubscribed).toHaveBeenCalledOnce();
  });
});
