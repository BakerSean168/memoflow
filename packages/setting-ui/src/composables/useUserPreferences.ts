import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { unwrapOrThrowError } from '@memoflow/transport-contracts/result';
import type {
  PreferenceMutationReceipt,
  PreferenceNamespacePatch,
  PreferenceNamespaceResponse,
  ResetUserPreferencesResponse,
} from '@memoflow/setting-contracts';
import { createSystemTimeZoneSource } from '@memoflow/time';
import { settingUiHost } from '../setting-ui-host';

type PresentationResponse = Extract<PreferenceNamespaceResponse, { namespace: 'presentation' }>;
type RegionalResponse = Extract<PreferenceNamespaceResponse, { namespace: 'regional' }>;

export function useUserPreferences() {
  const { t } = useI18n();
  const service = settingUiHost.useStrictInject(
    settingUiHost.SETTING_SERVICE_KEY,
    'SettingService',
  );
  const presentation = ref<PresentationResponse | null>(null);
  const regional = ref<RegionalResponse | null>(null);
  const isLoading = ref(false);
  const error = ref<string | null>(null);
  const handleError = settingUiHost.createComposableHandleError({
    t,
    setError: (message) => {
      error.value = message;
    },
  });

  async function loadNamespace(namespace: 'presentation' | 'regional') {
    const response = unwrapOrThrowError<PreferenceNamespaceResponse>(
      await service.getPreferenceNamespace(namespace),
    );
    if (response.namespace !== namespace) {
      throw new TypeError(
        `Preference namespace response mismatch: expected ${namespace}, got ${response.namespace}`,
      );
    }
    if (namespace === 'presentation') presentation.value = response as PresentationResponse;
    else {
      const regionalResponse = response as RegionalResponse;
      // Revision 0 is a virtual default, not a stored choice: keep the
      // device timezone in session so opening settings never patches UTC
      // over it. The first regional write carries that session timezone so a
      // change of any other regional field cannot persist the UTC default.
      regional.value =
        regionalResponse.revision === 0
          ? {
              ...regionalResponse,
              preferences: {
                ...regionalResponse.preferences,
                timeZone: createSystemTimeZoneSource().currentTimeZoneId(),
              },
            }
          : regionalResponse;
    }
  }

  async function loadPreferences() {
    isLoading.value = true;
    error.value = null;
    try {
      await Promise.all([loadNamespace('presentation'), loadNamespace('regional')]);
      return true;
    } catch (cause) {
      handleError(cause, 'setting.errors.loadFailed');
      return false;
    } finally {
      isLoading.value = false;
    }
  }

  // Per-namespace single-flight lane: rapid edits merge into one request
  // issued against the latest known revision, so consecutive changes can
  // never race each other into a 409. Resets queue behind pending patches.
  type PatchWaiter<P> = { patch: P; resolve: (ok: boolean) => void };
  type Lane<P> = { pending: PatchWaiter<P>[]; scheduled: boolean; chain: Promise<void> };
  const lanes: {
    presentation: Lane<PreferenceNamespacePatch<'presentation'>>;
    regional: Lane<PreferenceNamespacePatch<'regional'>>;
  } = {
    presentation: { pending: [], scheduled: false, chain: Promise.resolve() },
    regional: { pending: [], scheduled: false, chain: Promise.resolve() },
  };

  async function drainLane(namespace: 'presentation' | 'regional'): Promise<void> {
    const lane = lanes[namespace] as Lane<Record<string, unknown>>;
    const batch = lane.pending.splice(0);
    if (batch.length === 0) return;
    const current = namespace === 'presentation' ? presentation.value : regional.value;
    if (!current) {
      for (const waiter of batch) waiter.resolve(false);
      return;
    }
    const merged = Object.assign({}, ...batch.map((waiter) => waiter.patch));
    // The first regional write materializes the whole effective session
    // payload. At revision 0 `regional.value.preferences` already holds the
    // device timezone, so a dateStyle/timeStyle/weekStartsOn edit cannot
    // persist the UTC default over it.
    const submitted =
      namespace === 'regional' && current.revision === 0
        ? ({ ...current.preferences, ...merged } as typeof merged)
        : merged;
    error.value = null;
    try {
      const receipt = unwrapOrThrowError<PreferenceMutationReceipt>(
        await service.patchPreferenceNamespace(namespace, submitted as never, current.revision),
      );
      const next = {
        namespace,
        preferences: { ...current.preferences, ...merged },
        revision: receipt.revision,
      };
      if (namespace === 'presentation') presentation.value = next as PresentationResponse;
      else regional.value = next as RegionalResponse;
      for (const waiter of batch) waiter.resolve(true);
    } catch (cause) {
      handleError(cause, 'setting.errors.updateFailed');
      await loadNamespace(namespace).catch(() => undefined);
      for (const waiter of batch) waiter.resolve(false);
    }
  }

  function enqueuePatch<P>(namespace: 'presentation' | 'regional', patch: P): Promise<boolean> {
    const lane = lanes[namespace] as Lane<P>;
    return new Promise<boolean>((resolve) => {
      lane.pending.push({ patch, resolve });
      if (!lane.scheduled) {
        lane.scheduled = true;
        lane.chain = lane.chain.then(async () => {
          lane.scheduled = false;
          await drainLane(namespace);
        });
      }
    });
  }

  function patchPresentation(patch: PreferenceNamespacePatch<'presentation'>) {
    return enqueuePatch('presentation', patch);
  }

  function patchRegional(patch: PreferenceNamespacePatch<'regional'>) {
    return enqueuePatch('regional', patch);
  }

  function enqueueReset<T>(namespace: 'presentation' | 'regional', task: () => Promise<T>) {
    const lane = lanes[namespace];
    const result = lane.chain.then(task);
    lane.chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function resetPreferenceNamespace(namespace: 'presentation' | 'regional') {
    return enqueueReset(namespace, async () => {
      const current = namespace === 'presentation' ? presentation.value : regional.value;
      if (!current) return false;
      error.value = null;
      try {
        unwrapOrThrowError(await service.resetPreferenceNamespace(namespace, current.revision));
        await loadNamespace(namespace);
        return true;
      } catch (cause) {
        handleError(cause, 'setting.errors.resetFailed');
        await loadNamespace(namespace).catch(() => undefined);
        return false;
      }
    });
  }

  function resetAllUserPreferences(): Promise<boolean> {
    // Occupy both lanes synchronously: capture the work already queued, then
    // point both chains at this reset before returning. An edit issued while
    // the reset is in flight therefore queues behind it instead of firing a
    // patch with the pre-reset revision and colliding into a 409.
    const queued = [lanes.presentation.chain, lanes.regional.chain];
    const result = Promise.all(queued).then(async () => {
      const currentPresentation = presentation.value;
      const currentRegional = regional.value;
      if (!currentPresentation || !currentRegional) return false;

      error.value = null;
      try {
        unwrapOrThrowError<ResetUserPreferencesResponse>(
          await service.resetUserPreferences({
            presentation: currentPresentation.revision,
            regional: currentRegional.revision,
          }),
        );
        await Promise.all([loadNamespace('presentation'), loadNamespace('regional')]);
        return true;
      } catch (cause) {
        handleError(cause, 'setting.errors.resetFailed');
        await Promise.all([
          loadNamespace('presentation').catch(() => undefined),
          loadNamespace('regional').catch(() => undefined),
        ]);
        return false;
      }
    });
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    lanes.presentation.chain = settled;
    lanes.regional.chain = settled;
    return result;
  }

  return {
    presentation: computed(() => presentation.value),
    regional: computed(() => regional.value),
    isLoading: computed(() => isLoading.value),
    error: computed(() => error.value),
    loadPreferences,
    patchPresentation,
    patchRegional,
    resetPreferenceNamespace,
    resetAllUserPreferences,
  };
}
