import { describe, expect, it } from 'vitest';
import { isHostCard, PluginManifestSchema, type CapabilityDescriptor } from './index';

describe('capability wire descriptor', () => {
  it('can cross a JSON boundary without implementation handles', () => {
    const descriptor: CapabilityDescriptor = {
      id: 'memoflow.goal.read:selected',
      apiVersion: 1,
      owner: 'goal',
      kind: 'query',
      inputSchemaRef: 'goal/selected',
      outputSchemaRef: 'goal/GetGoalRes',
      effects: ['read'],
      surfaces: ['desktop'],
      timeoutMs: 5000,
      idempotency: 'none',
    };
    expect(JSON.parse(JSON.stringify(descriptor))).toEqual(descriptor);
  });
});

describe('frozen package manifest shape', () => {
  /**
   * Verbatim BodySense 0.1.0 package manifest (`/data/home/projects/bodysense-wt-embed/manifest.json`,
   * read 2026-12-07). It uses the plan's frozen activation array, `memoflow/1`
   * bridge token, named network origin lists, and a package-owned card
   * declaration; none of these grant host authorization.
   */
  const bodySenseManifest = {
    manifestVersion: 1 as const,
    id: 'bodysense.body',
    name: 'BodySense',
    version: '0.1.0',
    publisher: { id: 'bodysense' },
    engines: { memoflowPluginApi: '>=1.0.0 <2.0.0' },
    platforms: ['desktop' as const],
    sidecar: {
      protocol: 'mcp-stdio' as const,
      binaries: {
        linux: 'bin/linux-amd64/bodysense-kernel',
        darwin: 'bin/darwin-arm64/bodysense-kernel',
        win32: 'bin/windows-amd64/bodysense-kernel.exe',
      },
      handshakeTimeoutMs: 10000,
      callTimeoutMs: 30000,
    },
    activation: [
      'page:body',
      'tool:bodysense_body_summary',
      'tool:bodysense_assessment_get',
      'tool:bodysense_training_plan_get',
    ],
    artifacts: [
      'ui/index.html',
      'context/schema.json',
      'mcp/adapter.json',
      'assets/anatomy/z-anatomy-muscles-v1.glb',
      'assets/anatomy/z-anatomy-muscles-v1.ATTRIBUTION.txt',
    ],
    ui: { entry: 'ui/index.html', bridge: 'memoflow/1' as const },
    capabilities: {
      imports: [
        'goal.read:selected',
        'task.propose',
        'relation.link:selected',
        'context.read:own',
        'context.write:own',
        'notification.emit:self',
      ],
      exports: [
        'plugin.bodysense.body.summary',
        'plugin.bodysense.body.assessment.get',
        'plugin.bodysense.body.training_plan.get',
      ],
    },
    context: {
      datasets: [
        {
          id: 'bodysense.body',
          schemaVersion: 1,
          objectTypes: ['assessment', 'metric', 'injury', 'training_plan'],
          layers: ['daily', 'digest'],
          retention: { dailyDays: 90, digest: 'keep' },
          sensitivity: 'private',
          writePolicy: 'user_confirmed' as const,
        },
      ],
    },
    contributes: {
      pages: [{ id: 'body', title: '身体', path: '/plugins/bodysense/body', view: 'main' }],
      cards: [{ id: 'body-summary', kind: 'summary' as const, tool: 'bodysense_assessment_get' }],
    },
    settingsSchema: { type: 'object', additionalProperties: false },
    network: { connectOrigins: [], resourceOrigins: [] },
  };

  it('accepts the real package manifest without widening host authorization', () => {
    const manifest = PluginManifestSchema.parse(bodySenseManifest);
    expect(manifest.id).toBe('bodysense.body');
    expect(manifest.activation).toEqual(bodySenseManifest.activation);
    expect(manifest.ui?.bridge).toBe('memoflow/1');
    expect(manifest.network).toEqual({ connectOrigins: [], resourceOrigins: [] });
    // The package card is a declaration only; the host has no renderable card.
    expect(manifest.contributes.cards.map(isHostCard)).toEqual([false]);
    expect(manifest.capabilities.imports).toEqual(bodySenseManifest.capabilities.imports);
  });
});
