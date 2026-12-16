import { LocalAgentModelVisibilityContextSchema } from '@memoflow/ai-contracts';
import { computed, getCurrentInstance, onBeforeUnmount, onMounted, ref } from 'vue';

import { sortModelsForProviderInstance } from '../t3-parity/model-ordering';

const STORAGE_PREFIX = 'ai:native-model-hidden:v2';
const ORDER_PREFIX = 'ai:native-model-order:v1';
// LocalAgentStatus can report 2,000 models. Allow an entire catalog plus
// entries from the last probe, so a bulk toggle does not lose absent slugs.
const MAX_MODEL_IDS = 4000;
// Shared within this renderer so a Settings toggle immediately invalidates
// the Composer's discovered-model projection without another Agent probe.
const revision = ref(0);

function storageKey(identity: string, instanceId: string, context: string | undefined): string {
  return identity && instanceId && LocalAgentModelVisibilityContextSchema.safeParse(context).success
    ? `${STORAGE_PREFIX}:${encodeURIComponent(identity)}:${encodeURIComponent(instanceId)}:${context}`
    : '';
}

function readIds(key: string): string[] {
  if (!key) return [];
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (!Array.isArray(value)) return [];
    return value
      .filter((modelId): modelId is string => typeof modelId === 'string' && Boolean(modelId))
      .slice(0, MAX_MODEL_IDS);
  } catch {
    return [];
  }
}

/**
 * Renderer-only display preference, scoped to the Desktop Profile and Agent
 * instance and verified probe context. Legacy v1 entries have no trustworthy
 * native context and are deliberately not reused or migrated. This does not change
 * the native model catalog, credentials, or an existing conversation model identity.
 */
export function useNativeModelVisibility(
  resolveIdentity: () => string,
  resolveContext: () => string | undefined,
) {
  const canPersist = computed(
    () =>
      Boolean(resolveIdentity()) &&
      LocalAgentModelVisibilityContextSchema.safeParse(resolveContext()).success,
  );
  function preferences(instanceId: string, context = resolveContext()) {
    void revision.value;
    const key = storageKey(resolveIdentity(), instanceId, context);
    return {
      hiddenModels: readIds(key),
      modelOrder: readIds(key.replace(STORAGE_PREFIX, ORDER_PREFIX)),
    };
  }
  function project<T>(
    instanceId: string,
    models: readonly T[],
    id: (model: T) => string,
    context = resolveContext(),
  ): T[] {
    const { hiddenModels, modelOrder } = preferences(instanceId, context);
    const hidden = new Set(hiddenModels);
    const visible = models.filter(
      (model) =>
        (typeof model === 'object' &&
          model !== null &&
          'isCustom' in model &&
          model.isCustom === true) ||
        !hidden.has(id(model)),
    );

    if (!modelOrder.length) return visible;
    return sortModelsForProviderInstance(
      visible.map((model) => ({ slug: id(model), model })),
      { modelOrder },
    ).map((item) => item.model);
  }
  function isVisible(instanceId: string, modelId: string, context = resolveContext()): boolean {
    return !preferences(instanceId, context).hiddenModels.includes(modelId);
  }
  function save(key: string, ids: readonly string[]): boolean {
    if (!key) return false;
    try {
      localStorage.setItem(key, JSON.stringify([...new Set(ids)].slice(-MAX_MODEL_IDS)));
      revision.value++;
      return true;
    } catch {
      // Denied storage is not silently represented as a persisted preference.
      return false;
    }
  }
  function setHiddenModels(instanceId: string, ids: readonly string[]) {
    return save(storageKey(resolveIdentity(), instanceId, resolveContext()), ids);
  }
  function setModelOrder(instanceId: string, ids: readonly string[]) {
    return save(
      storageKey(resolveIdentity(), instanceId, resolveContext()).replace(
        STORAGE_PREFIX,
        ORDER_PREFIX,
      ),
      ids,
    );
  }
  function setVisible(instanceId: string, modelId: string, visible: boolean): boolean {
    if (!canPersist.value || !instanceId || !modelId) return false;
    const { hiddenModels } = preferences(instanceId);
    if (hiddenModels.includes(modelId) !== visible) return true;
    return setHiddenModels(
      instanceId,
      visible ? hiddenModels.filter((id) => id !== modelId) : [...hiddenModels, modelId],
    );
  }
  const onStorage = (event: StorageEvent) => {
    if (!event.key || event.key.startsWith(STORAGE_PREFIX) || event.key.startsWith(ORDER_PREFIX))
      revision.value++;
  };
  if (getCurrentInstance()) {
    onMounted(() => window.addEventListener('storage', onStorage));
    onBeforeUnmount(() => window.removeEventListener('storage', onStorage));
  }
  return {
    canPersist,
    isVisible,
    setVisible,
    preferences,
    project,
    setHiddenModels,
    setModelOrder,
  };
}
