// @vitest-environment happy-dom
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { createI18n } from 'vue-i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  PluginCardsReadAllResponseSchema,
  PluginCardsReadResponseSchema,
  PluginManifestSchema,
  type PluginCardDescriptor,
  type PluginCardSurface,
  type PluginCardView,
  type PluginManifest,
} from '@memoflow/plugin-contracts';
import { PluginRegistry, type PluginInstallation } from './plugin-registry';
import { PluginToolRegistry, type PluginTool } from './plugin-tool-registry';
import { createPluginCardService, PLUGIN_CARD_FETCH_TIMEOUT_MS } from './plugin-cards';
import { composePlugins } from '../runtime/compose-plugins';
import { productionLocaleMessages } from '@memoflow/app-vue/locales/production-messages';
import PluginSummaryCards from '../../renderer/plugins/PluginSummaryCards.vue';

const AS_OF = '2026-12-06T09:30:00Z';
const PLUGIN_ID = 'demo.body';
const WEIGHT = 'plugin.demo.body.weight';
const NOTE = 'plugin.demo.body.note';

function memoryDb() {
  const db = {
    getAll: async <T>() => [] as T[],
    execute: vi.fn(async () => ({})),
    writeTransaction: async <T>(work: (tx: unknown) => Promise<T>) => work(db),
  };
  return db;
}

/** Three host-rendered shapes plus one link, all on the plugin-home surface. */
function cards(): PluginCardDescriptor[] {
  return [
    {
      id: 'weight',
      kind: 'metric',
      surface: 'plugin-home',
      title: 'Weight',
      value: 0,
      label: 'Latest body weight',
      unit: 'kg',
      sourceRef: 'evidence/weight.jsonl#L12',
      asOf: AS_OF,
      revision: 'v3',
      status: 'ok',
      source: { capability: WEIGHT, input: { window: 'latest' } },
    },
    {
      id: 'progress',
      kind: 'summary',
      surface: 'plugin-home',
      title: 'Progress',
      value: 'placeholder',
      label: 'Weekly summary',
      sourceRef: 'evidence/progress.md#L4',
      asOf: AS_OF,
      revision: 'v3',
      status: 'stale',
      source: { capability: NOTE },
    },
    {
      id: 'goal',
      kind: 'link',
      surface: 'plugin-home',
      title: 'Related goal',
      value: 'Open training goal',
      target: { route: '/goals/goal-1' },
      sourceRef: 'relation/goal-1',
      asOf: AS_OF,
      revision: 'v3',
      status: 'ok',
    },
  ];
}

function manifest(overrides: Partial<Record<string, unknown>> = {}): PluginManifest {
  return PluginManifestSchema.parse(rawManifest(overrides));
}

function rawManifest(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    manifestVersion: 1,
    id: PLUGIN_ID,
    version: '1.0.0',
    publisher: { id: 'demo' },
    engines: { memoflowPluginApi: '^1.0.0' },
    platforms: ['desktop'],
    artifacts: ['ui/index.html', 'context/schema.json'],
    ui: { entry: 'ui/index.html', bridge: 1 },
    capabilities: { imports: [], exports: [WEIGHT, NOTE] },
    context: { datasets: [] },
    contributes: { cards: cards() },
    ...overrides,
  };
}

function readTool(name: string, run: () => unknown, timeoutMs = 500): PluginTool {
  return {
    name,
    description: name,
    inputSchema: z.object({}).passthrough(),
    outputSchema: z.object({ value: z.union([z.number(), z.string()]) }).strict(),
    effect: 'read',
    requiredScope: 'plugin.read',
    timeoutMs,
    idempotency: 'none',
    execute: async () => run(),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function setup(
  noteExport: 'ok' | 'missing' | 'throws' | 'slow' = 'ok',
  note: { delay?: Promise<unknown>; timeoutMs?: number } = {},
) {
  const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-plugin-cards-'));
  const db = memoryDb();
  const registry = new PluginRegistry(db as never);
  const record: PluginInstallation = {
    manifest: manifest(),
    repository: 'https://github.com/demo/body',
    codeDirectory: join(root, 'code', PLUGIN_ID),
    state: 'installed',
    generation: 1,
  };
  registry.installations.set(PLUGIN_ID, record);
  const tools = new PluginToolRegistry();
  const composed = composePlugins({
    db: db as never,
    paths: { pluginCodeRoot: join(root, 'code'), pluginDataRoot: join(root, 'data') },
    registry,
    tools,
    toolsFor: () => {
      const provided = [readTool(WEIGHT, () => ({ value: 72.4 }))];
      if (noteExport === 'ok')
        provided.push(readTool(NOTE, () => ({ value: 'Steady progress this week' })));
      if (noteExport === 'throws')
        provided.push(
          readTool(NOTE, () => {
            throw new Error('remote exploded: secret-token=abc123');
          }),
        );
      if (noteExport === 'slow')
        provided.push(readTool(NOTE, () => note.delay, note.timeoutMs ?? 120_000));
      return provided;
    },
  });
  // Real lifecycle: enable registers exports at generation 2.
  await composed.supervisor.enable(PLUGIN_ID);
  return { root, registry, composed };
}

async function mountCards(views: readonly PluginCardView[], loading = false) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/goals/:id', name: 'goal', component: { template: '<div />' } }],
  });
  await router.push('/goals/goal-1');
  await router.isReady();
  return mount(PluginSummaryCards, {
    props: { cards: views, loading },
    global: { plugins: [router] },
  });
}

/** Real registry, tool registry and export port; only the grant set varies. */
function grantHarness(granted: ReadonlySet<string>) {
  const db = memoryDb();
  const registry = new PluginRegistry(db as never);
  const record: PluginInstallation = {
    manifest: manifest(),
    repository: 'https://github.com/demo/body',
    codeDirectory: '/tmp/memoflow-card-grant',
    state: 'enabled',
    generation: 2,
  };
  registry.installations.set(PLUGIN_ID, record);
  const calls: string[] = [];
  const tools = new PluginToolRegistry();
  tools.register(record.manifest, record.generation, () => record.generation, [
    readTool(WEIGHT, () => {
      calls.push(WEIGHT);
      return { value: 72.4 };
    }),
    readTool(NOTE, () => {
      calls.push(NOTE);
      return { value: 'Steady progress this week' };
    }),
  ]);
  const service = createPluginCardService({
    registry,
    exports: { call: (capability, input) => tools.invokeRead(capability, input) },
    granted: () => granted,
  });
  return { registry, record, tools, service, calls };
}

const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

describe('host summary cards: manifest contract', () => {
  it('accepts the three shapes and rejects unknown kinds, extra fields and undeclared sources', () => {
    const parsed = manifest();
    expect(parsed.contributes.cards.map((card) => card.kind)).toEqual([
      'metric',
      'summary',
      'link',
    ]);

    const unknownKind = rawManifest();
    (unknownKind.contributes as { cards: unknown[] }).cards = [{ ...cards()[0], kind: 'chart' }];
    expect(PluginManifestSchema.safeParse(unknownKind).success).toBe(false);

    const extraField = rawManifest();
    (extraField.contributes as { cards: unknown[] }).cards = [
      { ...cards()[0], html: '<b>plugin markup</b>' },
    ];
    expect(PluginManifestSchema.safeParse(extraField).success).toBe(false);

    const undeclared = rawManifest();
    (undeclared.contributes as { cards: unknown[] }).cards = [
      { ...cards()[1], source: { capability: 'plugin.demo.body.other' } },
    ];
    expect(PluginManifestSchema.safeParse(undeclared).success).toBe(false);

    const externalTarget = rawManifest();
    (externalTarget.contributes as { cards: unknown[] }).cards = [
      { ...cards()[2], target: { route: 'https://example.com/goal' } },
    ];
    expect(PluginManifestSchema.safeParse(externalTarget).success).toBe(false);
  });
});

describe('host summary cards: enabled generations', () => {
  it('reads all three shapes through the real export registry and survives the wire schema', async () => {
    const { root, composed } = await setup();
    roots.push(root);
    const handle = composed.cards.open(PLUGIN_ID);

    const views = await composed.cards.read(handle, 'plugin-home');
    expect(views.map((view) => view.state)).toEqual(['ready', 'ready', 'ready']);
    expect(views[0]).toMatchObject({ value: 72.4 });
    expect(views[1]).toMatchObject({ value: 'Steady progress this week' });
    expect(views[2]).toMatchObject({ value: 'Open training goal' });

    const response = await composed.cards.readRequest({
      pluginId: PLUGIN_ID,
      surface: 'plugin-home',
      generation: handle.generation,
    });
    const parsed = PluginCardsReadResponseSchema.parse(response);
    expect(parsed.ok).toBe(true);
  });

  it('returns nothing once the plugin is disabled', async () => {
    const { root, composed } = await setup();
    roots.push(root);
    const handle = composed.cards.open(PLUGIN_ID);

    await composed.supervisor.disable(PLUGIN_ID);
    await expect(composed.cards.read(handle, 'plugin-home')).rejects.toMatchObject({
      code: 'CARD_NOT_ENABLED',
    });
    expect(() => composed.cards.open(PLUGIN_ID)).toThrow(
      expect.objectContaining({ code: 'CARD_NOT_ENABLED' }),
    );
  });

  it('fails an older generation handle after a disable/enable cycle', async () => {
    const { root, composed } = await setup();
    roots.push(root);
    const handle = composed.cards.open(PLUGIN_ID);

    await composed.supervisor.disable(PLUGIN_ID);
    await composed.supervisor.enable(PLUGIN_ID);
    await expect(composed.cards.read(handle, 'plugin-home')).rejects.toMatchObject({
      code: 'CARD_STALE_HANDLE',
    });
    await expect(
      composed.cards.readRequest({
        pluginId: PLUGIN_ID,
        surface: 'plugin-home',
        generation: handle.generation,
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'CARD_STALE_HANDLE' } });
  });

  it('degrades a missing export and a throwing export without leaking raw text', async () => {
    const missing = await setup('missing');
    roots.push(missing.root);
    const missingViews = await missing.composed.cards.read(
      missing.composed.cards.open(PLUGIN_ID),
      'plugin-home',
    );
    expect(missingViews[1]).toMatchObject({
      state: 'unavailable',
      reason: 'CAPABILITY_UNAVAILABLE',
    });

    const throwing = await setup('throws');
    roots.push(throwing.root);
    const throwingViews = await throwing.composed.cards.read(
      throwing.composed.cards.open(PLUGIN_ID),
      'plugin-home',
    );
    expect(throwingViews[1]).toMatchObject({
      state: 'unavailable',
      reason: 'CAPABILITY_UNAVAILABLE',
    });
    expect(JSON.stringify(throwingViews)).not.toContain('secret-token');
    expect(JSON.stringify(throwingViews)).not.toContain('remote exploded');
  });
});

describe('host summary cards: fetch budget', () => {
  it('caps a slow export at the card budget and discards its late value', async () => {
    vi.useFakeTimers();
    const delay = deferred<unknown>();
    const { root, composed } = await setup('slow', {
      delay: delay.promise,
      timeoutMs: 120_000,
    });
    roots.push(root);
    const handle = composed.cards.open(PLUGIN_ID);

    const pending = composed.cards.read(handle, 'plugin-home');
    await vi.advanceTimersByTimeAsync(PLUGIN_CARD_FETCH_TIMEOUT_MS);
    const views = await pending;

    expect(views[0]).toMatchObject({ state: 'ready', value: 72.4 });
    expect(views[1]).toMatchObject({
      state: 'unavailable',
      reason: 'CAPABILITY_UNAVAILABLE',
    });
    expect(views[2]).toMatchObject({ state: 'ready', value: 'Open training goal' });

    // The export finally answers inside its own 120s tool budget, long after the
    // card budget expired. The settled view must not change.
    delay.resolve({ value: 'too late' });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(views[1]).toMatchObject({
      state: 'unavailable',
      reason: 'CAPABILITY_UNAVAILABLE',
    });
  });
});

describe('host summary cards: link target allowlist', () => {
  function parseTarget(route: string) {
    const raw = rawManifest();
    (raw.contributes as { cards: unknown[] }).cards = [{ ...cards()[2], target: { route } }];
    return PluginManifestSchema.safeParse(raw);
  }

  it('accepts the plugin page and every enumerated public surface', () => {
    for (const route of [
      '/',
      '/plugins/bodysense/body',
      '/goals/goal-1',
      '/tasks/task-1',
      '/routines',
      '/schedule/calendar',
      '/repository',
      '/notifications',
      '/ai/chat',
      '/goals/goal-1?tab=review',
    ]) {
      expect(parseTarget(route).success, route).toBe(true);
    }
  });

  it('rejects settings, auth, account management, diagnostics and anything else', () => {
    for (const route of [
      '/settings',
      '/settings/privacy',
      '/auth/login',
      '/account/center',
      '/sse-monitor',
      '/unknown-surface',
      'https://example.com/goal',
      '//evil.example/goal',
      '/plugins/../settings',
      '/plugins/%2e%2e/settings',
    ]) {
      expect(parseTarget(route).success, route).toBe(false);
    }
  });
});

describe('host summary cards: export grants', () => {
  it('never calls an export the manifest does not declare', async () => {
    const { registry, tools } = grantHarness(new Set());
    const calls: string[] = [];
    const undeclared = {
      ...cards()[0],
      source: { capability: 'plugin.demo.body.secret' },
    } as PluginCardDescriptor;
    const service = createPluginCardService({
      registry: {
        installations: registry.installations,
        cardsForSurface: () => [undeclared],
      },
      exports: {
        call: (capability, input) => {
          calls.push(capability);
          return tools.invokeRead(capability, input);
        },
      },
      granted: () => new Set(['plugin.demo.body.secret']),
    });

    const views = await service.read({ pluginId: PLUGIN_ID, generation: 2 }, 'plugin-home');
    expect(views[0]).toMatchObject({ state: 'unavailable', reason: 'CAPABILITY_UNAVAILABLE' });
    expect(calls).toEqual([]);
  });

  it('skips a declared export outside the granted subset and reads the full set', async () => {
    const subset = grantHarness(new Set([WEIGHT]));
    const subsetViews = await subset.service.read(subset.service.open(PLUGIN_ID), 'plugin-home');
    expect(subsetViews[0]).toMatchObject({ state: 'ready', value: 72.4 });
    expect(subsetViews[1]).toMatchObject({
      state: 'unavailable',
      reason: 'CAPABILITY_UNAVAILABLE',
    });
    expect(subset.calls).toEqual([WEIGHT]);

    const full = grantHarness(new Set(manifest().capabilities.exports));
    const fullViews = await full.service.read(full.service.open(PLUGIN_ID), 'plugin-home');
    expect(fullViews.map((view) => view.state)).toEqual(['ready', 'ready', 'ready']);
    expect(full.calls).toEqual([WEIGHT, NOTE]);
  });

  it('still fails a stale generation with CARD_STALE_HANDLE, not a grant reason', async () => {
    const { record, service } = grantHarness(new Set(manifest().capabilities.exports));
    const handle = service.open(PLUGIN_ID);
    record.generation = 3;

    await expect(service.read(handle, 'plugin-home')).rejects.toMatchObject({
      code: 'CARD_STALE_HANDLE',
    });
  });

  it('re-reads the registry subset on each fetch so a grants-UI write applies without restarting', async () => {
    const { root, registry, composed } = await setup('ok');
    roots.push(root);
    const handle = composed.cards.open(PLUGIN_ID);

    // No explicit row: every declared export is granted.
    expect((await composed.cards.read(handle, 'plugin-home')).map((view) => view.state)).toEqual([
      'ready',
      'ready',
      'ready',
    ]);

    await registry.saveGrants(PLUGIN_ID, { imports: [], exports: [WEIGHT] });
    const subset = await composed.cards.read(handle, 'plugin-home');
    expect(subset[0]).toMatchObject({ state: 'ready', value: 72.4 });
    expect(subset[1]).toMatchObject({
      state: 'unavailable',
      reason: 'CAPABILITY_UNAVAILABLE',
    });

    // Re-granting the full declaration restores the fetch on the same handle.
    await registry.saveGrants(PLUGIN_ID, {
      imports: [],
      exports: [WEIGHT, NOTE],
    });
    expect((await composed.cards.read(handle, 'plugin-home')).map((view) => view.state)).toEqual([
      'ready',
      'ready',
      'ready',
    ]);
  });

  it('discards an invokeRead result when its export grant is revoked before it returns', async () => {
    const delay = deferred<unknown>();
    const { root, registry, composed } = await setup('slow', {
      delay: delay.promise,
      timeoutMs: 120_000,
    });
    roots.push(root);
    const handle = composed.cards.open(PLUGIN_ID);

    const pending = composed.cards.read(handle, 'plugin-home');
    await registry.saveGrants(PLUGIN_ID, { imports: [], exports: [WEIGHT] });
    delay.resolve({ value: 'revoked payload' });

    const views = await pending;
    expect(views[0]).toMatchObject({ state: 'ready', value: 72.4 });
    expect(views[1]).toMatchObject({
      state: 'unavailable',
      reason: 'CAPABILITY_UNAVAILABLE',
    });
    expect(views[2]).toMatchObject({ state: 'ready', value: 'Open training goal' });
    expect(JSON.stringify(views)).not.toContain('revoked payload');
  });

  it('re-checks grants at delivery when parallel card aggregation waits on another export', async () => {
    const delay = deferred<unknown>();
    const { root, registry, composed } = await setup('slow', {
      delay: delay.promise,
      timeoutMs: 120_000,
    });
    roots.push(root);
    const handle = composed.cards.open(PLUGIN_ID);

    const pending = composed.cards.read(handle, 'plugin-home');
    // The fast metric already finished; revoke it while the summary is pending.
    await registry.saveGrants(PLUGIN_ID, { imports: [], exports: [NOTE] });
    delay.resolve({ value: 'still current' });

    const views = await pending;
    expect(views[0]).toMatchObject({
      state: 'unavailable',
      reason: 'CAPABILITY_UNAVAILABLE',
    });
    expect(views[1]).toMatchObject({ state: 'ready', value: 'still current' });
    expect(views[2]).toMatchObject({ state: 'ready', value: 'Open training goal' });
  });

  it('fails a pending card read after the plugin is disabled and re-enabled at a new generation', async () => {
    const delay = deferred<unknown>();
    const { root, composed } = await setup('slow', {
      delay: delay.promise,
      timeoutMs: 120_000,
    });
    roots.push(root);
    const handle = composed.cards.open(PLUGIN_ID);

    const pending = composed.cards.readRequest({
      pluginId: PLUGIN_ID,
      surface: 'plugin-home',
      generation: handle.generation,
    });
    await composed.supervisor.disable(PLUGIN_ID);
    await composed.supervisor.enable(PLUGIN_ID);
    delay.resolve({ value: 'old generation payload' });

    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: { code: 'CARD_STALE_HANDLE' },
    });
  });
});

interface AggregatePlugin {
  id: string;
  surface: PluginCardSurface;
  cardId: string;
  capability: string;
  value: number | string;
  kind: 'metric' | 'summary';
  /** Runs inside the real export call; used to simulate a concurrent lifecycle bump. */
  onRead?: () => void;
  /** Optional delayed export value, used to hold aggregation open. */
  pending?: Promise<unknown>;
}

function aggregateManifest(plugin: AggregatePlugin): PluginManifest {
  const card =
    plugin.kind === 'metric'
      ? {
          id: plugin.cardId,
          kind: 'metric' as const,
          surface: plugin.surface,
          title: plugin.cardId,
          value: 0,
          label: plugin.cardId,
          unit: 'kg',
          sourceRef: `evidence/${plugin.cardId}.json`,
          asOf: AS_OF,
          revision: 'v1',
          status: 'ok' as const,
          source: { capability: plugin.capability },
        }
      : {
          id: plugin.cardId,
          kind: 'summary' as const,
          surface: plugin.surface,
          title: plugin.cardId,
          value: 'placeholder',
          label: plugin.cardId,
          sourceRef: `evidence/${plugin.cardId}.md`,
          asOf: AS_OF,
          revision: 'v1',
          status: 'ok' as const,
          source: { capability: plugin.capability },
        };
  return PluginManifestSchema.parse({
    manifestVersion: 1,
    id: plugin.id,
    version: '1.0.0',
    publisher: { id: 'demo' },
    engines: { memoflowPluginApi: '^1.0.0' },
    platforms: ['desktop'],
    artifacts: ['ui/index.html', 'context/schema.json'],
    ui: { entry: 'ui/index.html', bridge: 1 },
    capabilities: { imports: [], exports: [plugin.capability] },
    context: { datasets: [] },
    contributes: { cards: [card] },
  });
}

/** Real registry, real tool registry and real card service for several plugins. */
function aggregateHarness(plugins: readonly AggregatePlugin[]) {
  const db = memoryDb();
  const registry = new PluginRegistry(db as never);
  const tools = new PluginToolRegistry();
  for (const plugin of plugins) {
    const manifest = aggregateManifest(plugin);
    const record: PluginInstallation = {
      manifest,
      repository: `https://github.com/demo/${plugin.id}`,
      codeDirectory: `/tmp/memoflow-${plugin.id}`,
      state: 'enabled',
      generation: 2,
    };
    registry.installations.set(plugin.id, record);
    tools.register(manifest, record.generation, () => record.generation, [
      readTool(plugin.capability, () => {
        plugin.onRead?.();
        return plugin.pending ?? { value: plugin.value };
      }),
    ]);
  }
  const service = createPluginCardService({
    registry,
    exports: { call: (capability, input) => tools.invokeRead(capability, input) },
    granted: (pluginId) => new Set(registry.grantedExports(pluginId)),
  });
  return { registry, service };
}

function aggregatePlugin(overrides: Partial<AggregatePlugin> & Pick<AggregatePlugin, 'id'>) {
  const plugin: AggregatePlugin = {
    surface: 'goal-detail',
    cardId: 'summary',
    capability: `plugin.${overrides.id}.summary`,
    value: 'latest assessment',
    kind: 'summary',
    ...overrides,
  };
  return plugin;
}

describe('host summary cards: cross-plugin aggregation', () => {
  it('keeps plugin-home and goal-detail surfaces isolated', async () => {
    const home = aggregatePlugin({
      id: 'demo.home',
      surface: 'plugin-home',
      cardId: 'home-card',
      value: 72,
      kind: 'metric',
    });
    const detail = aggregatePlugin({ id: 'demo.detail', cardId: 'detail-card' });
    const { service } = aggregateHarness([home, detail]);

    const detailResponse = await service.readAllRequest({ surface: 'goal-detail' });
    expect(detailResponse.ok).toBe(true);
    if (!detailResponse.ok) return;
    expect(
      detailResponse.groups.flatMap((group) => group.cards.map((view) => view.card.id)),
    ).toEqual(['detail-card']);

    const homeResponse = await service.readAllRequest({ surface: 'plugin-home' });
    expect(homeResponse.ok).toBe(true);
    if (!homeResponse.ok) return;
    expect(homeResponse.groups.flatMap((group) => group.cards.map((view) => view.card.id))).toEqual(
      ['home-card'],
    );
  });

  it('returns one group per enabled contributor in registry order', async () => {
    const alpha = aggregatePlugin({ id: 'demo.alpha', cardId: 'alpha-summary' });
    const beta = aggregatePlugin({
      id: 'demo.beta',
      cardId: 'beta-metric',
      value: 5,
      kind: 'metric',
    });
    const { service } = aggregateHarness([alpha, beta]);

    const response = await service.readAllRequest({ surface: 'goal-detail' });
    const parsed = PluginCardsReadAllResponseSchema.parse(response);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.groups.map((group) => group.pluginId)).toEqual(['demo.alpha', 'demo.beta']);
    expect(parsed.groups.map((group) => group.cards[0]?.card.id)).toEqual([
      'alpha-summary',
      'beta-metric',
    ]);
  });

  it('drops a disabled plugin while the other group and the response stay healthy', async () => {
    const alpha = aggregatePlugin({ id: 'demo.alpha', cardId: 'alpha-summary' });
    const beta = aggregatePlugin({ id: 'demo.beta', cardId: 'beta-summary' });
    const { registry, service } = aggregateHarness([alpha, beta]);

    const betaRecord = registry.installations.get(beta.id)!;
    betaRecord.state = 'disabled';

    const response = await service.readAllRequest({ surface: 'goal-detail' });
    expect(response.ok).toBe(true);
    if (!response.ok) return;
    expect(response.groups.map((group) => group.pluginId)).toEqual(['demo.alpha']);
  });

  it('drops only the plugin whose generation went stale during the read', async () => {
    const alpha = aggregatePlugin({ id: 'demo.alpha', cardId: 'alpha-summary' });
    const beta = aggregatePlugin({ id: 'demo.beta', cardId: 'beta-summary' });
    const { registry, service } = aggregateHarness([alpha, beta]);
    // Alpha's export runs first; bumping Beta's generation makes Beta's snapshotted handle stale.
    alpha.onRead = () => {
      registry.installations.get(beta.id)!.generation += 1;
    };

    const response = await service.readAllRequest({ surface: 'goal-detail' });
    expect(response.ok).toBe(true);
    if (!response.ok) return;
    expect(response.groups.map((group) => group.pluginId)).toEqual(['demo.alpha']);
  });

  it('rejects an unknown surface at the request schema with CARD_INVALID_REQUEST', async () => {
    const { service } = aggregateHarness([aggregatePlugin({ id: 'demo.alpha' })]);

    const response = await service.readAllRequest({ surface: 'settings' });
    expect(PluginCardsReadAllResponseSchema.parse(response)).toMatchObject({
      ok: false,
      error: { code: 'CARD_INVALID_REQUEST' },
    });
    expect(await service.readAllRequest({ surface: 'goal-detail', generation: 2 })).toMatchObject({
      ok: false,
      error: { code: 'CARD_INVALID_REQUEST' },
    });
  });

  it('re-checks grants for an earlier group while a later plugin read is pending', async () => {
    const delay = deferred<unknown>();
    const alpha = aggregatePlugin({ id: 'demo.alpha', cardId: 'alpha-summary' });
    const beta = aggregatePlugin({
      id: 'demo.beta',
      cardId: 'beta-summary',
      pending: delay.promise,
    });
    const { registry, service } = aggregateHarness([alpha, beta]);
    let started = false;
    beta.onRead = () => {
      started = true;
    };

    const pending = service.readAllRequest({ surface: 'goal-detail' });
    await vi.waitFor(() => expect(started).toBe(true));
    await registry.saveGrants('demo.alpha', { imports: [], exports: [] });
    delay.resolve({ value: 'beta latest' });

    const response = await pending;
    expect(response.ok).toBe(true);
    if (!response.ok) return;
    expect(response.groups.map((group) => group.pluginId)).toEqual(['demo.alpha', 'demo.beta']);
    expect(response.groups[0]!.cards[0]).toMatchObject({
      state: 'unavailable',
      reason: 'CAPABILITY_UNAVAILABLE',
    });
    expect(response.groups[1]!.cards[0]).toMatchObject({ state: 'ready', value: 'beta latest' });
  });

  it('drops an earlier group disabled while a later plugin read is pending', async () => {
    const delay = deferred<unknown>();
    const alpha = aggregatePlugin({ id: 'demo.alpha', cardId: 'alpha-summary' });
    const beta = aggregatePlugin({
      id: 'demo.beta',
      cardId: 'beta-summary',
      pending: delay.promise,
    });
    const { registry, service } = aggregateHarness([alpha, beta]);
    let started = false;
    beta.onRead = () => {
      started = true;
    };

    const pending = service.readAllRequest({ surface: 'goal-detail' });
    await vi.waitFor(() => expect(started).toBe(true));
    registry.installations.get('demo.alpha')!.state = 'disabled';
    delay.resolve({ value: 'beta latest' });

    const response = await pending;
    expect(response.ok).toBe(true);
    if (!response.ok) return;
    expect(response.groups.map((group) => group.pluginId)).toEqual(['demo.beta']);
    expect(response.groups[0]!.cards[0]).toMatchObject({ state: 'ready', value: 'beta latest' });
  });

  it('freezes the aggregated groups and their card lists', async () => {
    const { service } = aggregateHarness([aggregatePlugin({ id: 'demo.alpha' })]);

    const groups = await service.readAll('goal-detail');
    expect(Object.isFrozen(groups)).toBe(true);
    expect(Object.isFrozen(groups[0])).toBe(true);
    expect(Object.isFrozen(groups[0]!.cards)).toBe(true);
  });
});

describe('host summary cards: renderer', () => {
  it('renders title, value, sourceRef, asOf, revision and status for every shape', async () => {
    const { root, composed } = await setup();
    roots.push(root);
    const views = await composed.cards.read(composed.cards.open(PLUGIN_ID), 'plugin-home');
    const wrapper = await mountCards(views);

    const metric = wrapper.get('[data-testid="plugin-card-weight"]');
    expect(metric.attributes('data-card-kind')).toBe('metric');
    expect(metric.text()).toContain('Weight');
    expect(metric.text()).toContain('72.4');
    expect(metric.text()).toContain('kg');
    expect(metric.text()).toContain('Latest body weight');
    expect(metric.text()).toContain('evidence/weight.jsonl#L12');
    expect(metric.text()).toContain('2026-12-06 09:30');
    expect(metric.text()).toContain('rev v3');
    expect(metric.text()).toContain('ok');

    const summary = wrapper.get('[data-testid="plugin-card-progress"]');
    expect(summary.text()).toContain('Steady progress this week');
    expect(summary.text()).toContain('evidence/progress.md#L4');
    expect(summary.text()).toContain('过期');

    const link = wrapper.get('[data-testid="plugin-card-goal"]');
    const anchor = link.get('a');
    expect(anchor.text()).toContain('Open training goal');
    expect(anchor.attributes('href')).toBe('/goals/goal-1');
  });

  it('renders an unavailable card with contract text only', async () => {
    const { root, composed } = await setup('throws');
    roots.push(root);
    const views = await composed.cards.read(composed.cards.open(PLUGIN_ID), 'plugin-home');
    const wrapper = await mountCards(views);

    const summary = wrapper.get('[data-testid="plugin-card-progress"]');
    expect(summary.attributes('data-card-state')).toBe('unavailable');
    expect(summary.text()).toContain('暂不可用');
    expect(summary.text()).toContain('evidence/progress.md#L4');
    expect(summary.text()).not.toContain('secret-token');
    expect(summary.text()).not.toContain('remote exploded');
  });

  it('hides the whole area when there are no cards and shows skeletons while loading', async () => {
    const empty = await mountCards([]);
    expect(empty.find('[data-testid="plugin-summary-cards"]').exists()).toBe(false);

    const loading = await mountCards([], true);
    expect(loading.find('[data-testid="plugin-summary-cards"]').exists()).toBe(true);
    expect(loading.findAll('[data-testid="plugin-card-skeleton"]').length).toBeGreaterThan(0);
  });
});
