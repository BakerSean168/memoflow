import { installAiUiHost } from '@ai-ui-test-host/di/ai-ui-host';
installAiUiHost();
import { useNativeModelVisibility } from './nativeModelVisibility';
import { effectScope, ref } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import type {
  AgentInstance,
  AgentRegistrySnapshot,
  LocalAgentStatus,
} from '@memoflow/ai-contracts';
import { useAIModelCatalog, listSelectableModels, isModelSelectable } from './useAIModelCatalog';

const instance = (
  instanceId: string,
  driver: AgentInstance['driver'],
  enabled = true,
  legacyConnectionId?: string,
): AgentInstance => ({
  instanceId,
  driver,
  enabled,
  name: instanceId,
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
  ...(legacyConnectionId ? { legacyConnectionId } : {}),
});
const ready = (id: string): LocalAgentStatus => ({
  status: 'ready',
  models: [{ id, name: id }],
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
function catalogChannel() {
  let listener: ((change: { key: string; status: LocalAgentStatus | null }) => void) | undefined;
  const subscribeCatalog = vi.fn((callback: typeof listener) => {
    listener = callback;
    return () => {
      if (listener === callback) listener = undefined;
    };
  });
  return {
    subscribeCatalog,
    emit: (change: { key: string; status: LocalAgentStatus | null }) => listener?.(change),
    hasListener: () => Boolean(listener),
  };
}
function setup() {
  const identity = ref('profile-a');
  const snapshot: AgentRegistrySnapshot = {
    instances: [
      instance('codex', 'codex'),
      instance('work', 'codex', true, 'conn-work'),
      instance('off', 'pi', false, 'conn-off'),
      instance('goose', 'goose', true, 'provider'),
    ],
    bindings: [{ instanceId: 'goose', connectionId: 'provider', modelId: 'alpha' }],
  };
  const registry = { list: vi.fn(async () => snapshot) };
  const channel = catalogChannel();
  const native = {
    cachedCatalogConnection: vi.fn(async (id: string): Promise<LocalAgentStatus | null> => {
      if (id === 'provider')
        return {
          status: 'ready',
          models: [
            { id: 'alpha', name: 'Alpha' },
            { id: 'beta', name: 'Beta' },
          ],
        };
      if (id === 'implicit:codex') return ready('default-model');
      if (id === 'conn-work') return ready('work-model');
      return null;
    }),
    subscribeCatalog: channel.subscribeCatalog,
  };
  const refreshProviderModels = vi.fn(async () => ({
    models: [
      { id: 'alpha', name: 'Alpha' },
      { id: 'beta', name: 'Beta' },
    ],
  }));
  const scope = effectScope();
  const catalog = scope.run(() =>
    useAIModelCatalog({
      resolveIdentity: () => identity.value,
      registry,
      native,
      refreshProviderModels,
    }),
  )!;
  return {
    identity,
    snapshot,
    registry,
    native,
    channel,
    refreshProviderModels,
    catalog,
    scope,
  };
}
describe('identity-scoped read-only model catalog', () => {
  it('applies the reported instance order and bulk visibility without probing or changing another account', async () => {
    const { catalog, scope, native } = setup();
    const context = 'mvc1:' + 'e'.repeat(64);
    const models = [
      { id: 'a', name: 'A' },
      { id: 'b', name: 'B' },
      { id: 'c', name: 'C' },
    ];
    native.cachedCatalogConnection.mockResolvedValue({
      status: 'ready',
      modelVisibilityContext: context,
      models,
    });
    const prefs = useNativeModelVisibility(
      () => 'profile-a',
      () => context,
    );
    try {
      await catalog.refresh();
      const ids = (id: string) =>
        listSelectableModels(catalog.entries.value, id).map((model) => model.modelId);
      const calls = native.cachedCatalogConnection.mock.calls.length;
      prefs.setModelOrder('work', ['b', 'a']);
      expect(ids('work')).toEqual(['b', 'a', 'c']);
      expect(ids('codex')).toEqual(['a', 'b', 'c']);
      prefs.setHiddenModels('work', ['a', 'b', 'c']);
      expect(ids('work')).toEqual([]);
      expect(prefs.project('work', models, (model) => model.id, 'mvc1:' + 'f'.repeat(64))).toEqual(
        models,
      );
      expect(native.cachedCatalogConnection).toHaveBeenCalledTimes(calls);
    } finally {
      scope.stop();
      localStorage.clear();
    }
  });

  it('aggregates every enabled instance from persisted snapshots without probing', async () => {
    const { catalog, native, refreshProviderModels, scope } = setup();
    await catalog.refresh();
    expect(Object.keys(catalog.entries.value)).toEqual(['codex', 'work', 'goose']);
    expect(listSelectableModels(catalog.entries.value).map((m) => m.modelId)).toEqual([
      'default-model',
      'work-model',
      'alpha',
      'beta',
    ]);
    expect(isModelSelectable(catalog.entries.value, 'work', 'work-model')).toBe(true);
    expect(isModelSelectable(catalog.entries.value, 'off', 'work-model')).toBe(false);
    expect(isModelSelectable(catalog.entries.value, '', 'work-model')).toBe(false);
    expect(isModelSelectable(catalog.entries.value, 'unknown', 'work-model')).toBe(false);
    expect(native.cachedCatalogConnection).toHaveBeenCalledWith('implicit:codex');
    expect(native.cachedCatalogConnection).toHaveBeenCalledWith('conn-work');
    expect(refreshProviderModels).not.toHaveBeenCalled();
    scope.stop();
  });
  it('publishes per-instance loading, empty, unavailable and error independently', async () => {
    const { catalog, native, scope } = setup();
    const pending = deferred<LocalAgentStatus | null>();
    native.cachedCatalogConnection.mockImplementationOnce(() => pending.promise);
    native.cachedCatalogConnection.mockRejectedValueOnce(new Error('offline'));
    const refresh = catalog.refresh();
    await vi.waitFor(() => expect(catalog.entries.value.codex?.status).toBe('loading'));
    await vi.waitFor(() => expect(catalog.entries.value.work?.status).toBe('error'));
    expect(catalog.entries.value.codex?.reason).toBe('discovering');
    expect(isModelSelectable(catalog.entries.value, 'codex', 'cached')).toBe(false);
    pending.resolve({ status: 'login_required', message: 'Sign in' });
    await refresh;
    expect(catalog.entries.value.codex).toMatchObject({
      status: 'unavailable',
      reason: 'login_required',
      models: [],
    });
    native.cachedCatalogConnection.mockResolvedValueOnce({
      status: 'ready',
      models: [],
    });
    await catalog.refresh();
    expect(catalog.entries.value.codex).toMatchObject({
      status: 'ready',
      models: [],
    });
    scope.stop();
  });
  it('keeps a missing snapshot loading instead of starting a native probe', async () => {
    const { catalog, native, scope } = setup();
    native.cachedCatalogConnection.mockResolvedValue(null);
    await catalog.refresh();
    expect(catalog.entries.value.codex).toMatchObject({
      status: 'loading',
      reason: 'discovering',
      models: [],
    });
    expect(catalog.entries.value.work).toMatchObject({
      status: 'loading',
      reason: 'discovering',
      models: [],
    });
    expect(listSelectableModels(catalog.entries.value).map((model) => model.modelId)).toEqual([]);
    scope.stop();
  });
  it('ignores old epochs even when an older snapshot read finishes last', async () => {
    const { catalog, native, scope } = setup();
    const old = deferred<LocalAgentStatus | null>();
    native.cachedCatalogConnection.mockImplementationOnce(() => old.promise);
    const first = catalog.refresh();
    await vi.waitFor(() => expect(native.cachedCatalogConnection).toHaveBeenCalledTimes(3));
    await catalog.refresh();
    old.resolve(ready('stale-model'));
    await first;
    expect(catalog.entries.value.codex?.models.map((m) => m.modelId)).toEqual(['default-model']);
    scope.stop();
  });
  it('immediately isolates identity switches and rejects late results with reused instance ids', async () => {
    const { catalog, native, identity, scope } = setup();
    const old = deferred<LocalAgentStatus | null>();
    native.cachedCatalogConnection.mockImplementationOnce(() => old.promise);
    const first = catalog.refresh();
    await vi.waitFor(() => expect(native.cachedCatalogConnection).toHaveBeenCalledTimes(3));
    identity.value = 'profile-b';
    expect(catalog.entries.value).toEqual({});
    await catalog.refresh();
    old.resolve(ready('profile-a-only'));
    await first;
    expect(catalog.entries.value.codex?.models.map((m) => m.modelId)).toEqual(['default-model']);
    scope.stop();
  });
  it('reuses profile-owned verified AGY models for Workspace without another ACP', async () => {
    const { snapshot, catalog, native, scope } = setup();
    snapshot.instances.push(instance('antigravity', 'antigravity', true, 'conn-agy'));
    native.cachedCatalogConnection.mockImplementation(async (id: string) =>
      id === 'conn-agy'
        ? ready('gemini-3.8-flash')
        : id === 'implicit:codex'
          ? ready('default-model')
          : null,
    );
    await catalog.refresh();
    expect(native.cachedCatalogConnection).toHaveBeenCalledWith('conn-agy');
    expect(catalog.entries.value.antigravity).toMatchObject({
      status: 'ready',
      models: [
        {
          modelId: 'gemini-3.8-flash',
          providerId: 'conn-agy',
          agentKey: 'local:conn-agy',
        },
      ],
    });
    expect(isModelSelectable(catalog.entries.value, 'antigravity', 'gemini-3.8-flash')).toBe(true);
    scope.stop();
  });

  it('presents a saved Codex directory from the profile snapshot without spawning the CLI', async () => {
    const { catalog, native, scope } = setup();
    await catalog.refresh();
    expect(native.cachedCatalogConnection).toHaveBeenCalledWith('conn-work');
    expect(catalog.entries.value.work).toMatchObject({
      status: 'ready',
      models: [{ modelId: 'work-model' }],
    });
    expect(isModelSelectable(catalog.entries.value, 'work', 'work-model')).toBe(true);
    scope.stop();
  });

  it('presents the implicit default driver directory from the profile snapshot', async () => {
    const { catalog, native, scope } = setup();
    await catalog.refresh();
    expect(native.cachedCatalogConnection).toHaveBeenCalledWith('implicit:codex');
    expect(catalog.entries.value.codex?.models.map((m) => m.modelId)).toEqual(['default-model']);
    scope.stop();
  });

  it('opening the picker re-reads presented entries and only fills missing ones', async () => {
    const { catalog, native, refreshProviderModels, registry, snapshot, scope } = setup();
    await catalog.refresh();
    native.cachedCatalogConnection.mockClear();
    refreshProviderModels.mockClear();
    const registryRead = deferred<AgentRegistrySnapshot>();
    registry.list.mockReturnValueOnce(registryRead.promise);

    const opening = catalog.ensureLoaded();
    // T3 renders the presented directory immediately while its open refresh is
    // still in flight, so a cached list never flips into a loading state.
    expect(catalog.loading.value).toBe(false);
    expect(isModelSelectable(catalog.entries.value, 'work', 'work-model')).toBe(true);
    registryRead.resolve(snapshot);
    await opening;

    expect(native.cachedCatalogConnection).not.toHaveBeenCalled();
    expect(refreshProviderModels).not.toHaveBeenCalled();
    expect(catalog.loading.value).toBe(false);
    expect(isModelSelectable(catalog.entries.value, 'work', 'work-model')).toBe(true);
    scope.stop();
  });

  it('keeps the presented catalog when an open background read fails', async () => {
    const { catalog, registry, scope } = setup();
    await catalog.refresh();
    registry.list.mockRejectedValueOnce(new Error('registry offline'));
    await catalog.ensureLoaded();
    expect(catalog.loading.value).toBe(false);
    expect(catalog.entries.value.work).toMatchObject({
      status: 'ready',
      models: [{ modelId: 'work-model' }],
    });
    expect(isModelSelectable(catalog.entries.value, 'work', 'work-model')).toBe(true);
    scope.stop();
  });

  it('keeps Goose models bound to its native Connection when the picker reuses it', async () => {
    const { catalog, refreshProviderModels, scope } = setup();
    await catalog.refresh();
    const models = () =>
      catalog.entries.value.goose?.models.map((model) => [model.modelId, model.providerId]);
    expect(models()).toEqual([
      ['alpha', 'provider'],
      ['beta', 'provider'],
    ]);
    await catalog.ensureLoaded();
    expect(models()).toEqual([
      ['alpha', 'provider'],
      ['beta', 'provider'],
    ]);
    expect(refreshProviderModels).not.toHaveBeenCalled();
    scope.stop();
  });

  it('keeps the last presented directory when a snapshot read fails', async () => {
    const { catalog, native, scope } = setup();
    await catalog.refresh();
    native.cachedCatalogConnection.mockRejectedValueOnce(new Error('native discovery failed'));
    await catalog.refresh();
    expect(catalog.entries.value.work).toMatchObject({
      status: 'ready',
      models: [{ modelId: 'work-model' }],
    });
    expect(isModelSelectable(catalog.entries.value, 'work', 'work-model')).toBe(true);
    scope.stop();
  });

  it('treats a missing AGY snapshot as undiscovered without probing', async () => {
    const { snapshot, catalog, native, scope } = setup();
    snapshot.instances.push(instance('antigravity', 'antigravity', true, 'conn-agy'));
    await catalog.refresh();
    expect(native.cachedCatalogConnection).toHaveBeenCalledWith('conn-agy');
    expect(catalog.entries.value.antigravity).toMatchObject({
      status: 'loading',
      reason: 'discovering',
      models: [],
    });
    scope.stop();
  });

  it('ignores cached results returned after a Profile switch or superseded refresh', async () => {
    const { snapshot, catalog, native, identity, scope } = setup();
    snapshot.instances.push(instance('antigravity', 'antigravity', true, 'conn-agy'));
    const old = deferred<LocalAgentStatus | null>();
    let agy: Promise<LocalAgentStatus | null> = old.promise;
    native.cachedCatalogConnection.mockImplementation((id: string) =>
      id === 'conn-agy'
        ? agy
        : Promise.resolve(id === 'implicit:codex' ? ready('default-model') : null),
    );
    const first = catalog.refresh();
    await vi.waitFor(() => expect(native.cachedCatalogConnection).toHaveBeenCalledWith('conn-agy'));
    identity.value = 'profile-b';
    expect(catalog.entries.value).toEqual({});
    agy = Promise.resolve(ready('new-owner-model'));
    await catalog.refresh();
    old.resolve(ready('old-owner-model'));
    await first;
    expect(catalog.entries.value.antigravity?.models.map((m) => m.modelId)).toEqual([
      'new-owner-model',
    ]);
    scope.stop();
  });

  it('filters disabled instances after refresh without deleting user preferences', async () => {
    const { catalog, snapshot, scope } = setup();
    await catalog.refresh();
    snapshot.instances[1]!.enabled = false;
    await catalog.refresh();
    expect(catalog.entries.value.work).toBeUndefined();
    snapshot.instances[1]!.enabled = true;
    await catalog.refresh();
    expect(isModelSelectable(catalog.entries.value, 'work', 'work-model')).toBe(true);
    scope.stop();
  });

  it('applies catalog events in place without another snapshot read', async () => {
    const { catalog, native, channel, scope } = setup();
    await catalog.refresh();
    const reads = native.cachedCatalogConnection.mock.calls.length;

    channel.emit({ key: 'implicit:codex', status: ready('event-model') });
    expect(catalog.entries.value.codex?.models.map((model) => model.modelId)).toEqual([
      'event-model',
    ]);
    expect(native.cachedCatalogConnection.mock.calls.length).toBe(reads);

    channel.emit({
      key: 'conn-work',
      status: { status: 'login_required', message: 'Sign in' },
    });
    expect(catalog.entries.value.work).toMatchObject({
      status: 'unavailable',
      reason: 'login_required',
      models: [],
    });

    channel.emit({ key: 'conn-work', status: null });
    expect(catalog.entries.value.work).toMatchObject({
      status: 'loading',
      reason: 'discovering',
      models: [],
    });
    expect(native.cachedCatalogConnection.mock.calls.length).toBe(reads);
    scope.stop();
  });

  it('ignores events for unknown connections and unsubscribes on scope disposal', async () => {
    const { catalog, channel, scope } = setup();
    await catalog.refresh();
    const before = catalog.entries.value.codex;
    channel.emit({ key: 'unknown-connection', status: ready('unknown-model') });
    expect(catalog.entries.value.codex).toBe(before);
    expect(channel.hasListener()).toBe(true);
    scope.stop();
    expect(channel.hasListener()).toBe(false);
  });
});
