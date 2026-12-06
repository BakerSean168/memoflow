// @vitest-environment happy-dom
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  PluginCardsReadResponseSchema,
  PluginManifestSchema,
  type PluginCardDescriptor,
  type PluginCardView,
  type PluginManifest,
} from '@memoflow/plugin-contracts';
import { PluginRegistry, type PluginInstallation } from './plugin-registry';
import { PluginToolRegistry, type PluginTool } from './plugin-tool-registry';
import { composePlugins } from '../runtime/compose-plugins';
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

function readTool(name: string, run: () => unknown): PluginTool {
  return {
    name,
    description: name,
    inputSchema: z.object({}).passthrough(),
    outputSchema: z.object({ value: z.union([z.number(), z.string()]) }).strict(),
    effect: 'read',
    requiredScope: 'plugin.read',
    timeoutMs: 500,
    idempotency: 'none',
    execute: async () => run(),
  };
}

async function setup(noteExport: 'ok' | 'missing' | 'throws' = 'ok') {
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

const roots: string[] = [];
afterEach(async () => {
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
