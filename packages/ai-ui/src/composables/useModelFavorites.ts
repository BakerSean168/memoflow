import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue';
import type { ComposerModel } from './useAIModelCatalog';

type FavoriteModel = Pick<ComposerModel, 'agentInstanceId' | 'agentKey' | 'key'>;
const revision = ref(0);
const FAVORITES_KEY = 'ai:composer:model-favorites:v1';
export const modelIdentity = (model: FavoriteModel) => {
  // An implicit native instance keeps its favorite when selection materializes
  // a Connection. Read the previous Connection-based tuple as well.
  const owner = model.agentInstanceId ? 'local:' + model.agentInstanceId : model.agentKey;
  return owner + '::' + model.key;
};
const favoriteIdentities = (model: FavoriteModel) => [
  modelIdentity(model),
  model.agentKey + '::' + model.key,
];

/** Share the existing profile-local tuple format across settings and all open pickers. */
export function useModelFavorites(resolveIdentityScope: () => string) {
  const favoritesStorageKey = computed(() => {
    const identity = resolveIdentityScope();
    return identity ? `${FAVORITES_KEY}:${identity}` : '';
  });
  const favorites = ref<string[]>([]);
  const isFavorite = (model: FavoriteModel) =>
    favoriteIdentities(model).some((key) => favorites.value.includes(key));

  function favoriteSlugs(instance: Omit<FavoriteModel, 'key'>) {
    const prefixes = favoriteIdentities({ ...instance, key: '' });
    const slugs = new Set<string>();
    for (const tuple of favorites.value) {
      const prefix = prefixes.find((key) => tuple.startsWith(key));
      if (prefix) {
        const slug = tuple.slice(prefix.length);
        if (slug && slug.length <= 512) slugs.add(slug);
      }
    }
    return [...slugs];
  }

  function storeFavorites() {
    // Favorites are per cloud identity or desktop Profile, never shared by
    // different users of the same device. No identity means no persistence.
    if (!favoritesStorageKey.value) return;
    try {
      localStorage.setItem(favoritesStorageKey.value, JSON.stringify(favorites.value));
      revision.value++;
    } catch {
      // A denied storage permission never prevents choosing a model.
    }
  }
  function toggleFavorite(model: FavoriteModel) {
    const key = modelIdentity(model);
    favorites.value = isFavorite(model)
      ? favorites.value.filter((item) => !favoriteIdentities(model).includes(item))
      : [...favorites.value, key].slice(-100);
    storeFavorites();
  }
  watch(
    [favoritesStorageKey, revision],
    ([key]) => {
      favorites.value = [];
      if (!key) return;
      try {
        const value: unknown = JSON.parse(localStorage.getItem(key) || '[]');
        if (Array.isArray(value))
          favorites.value = value
            .filter((item): item is string => typeof item === 'string')
            .slice(0, 100);
      } catch {
        favorites.value = [];
      }
    },
    { immediate: true, flush: 'sync' },
  );

  function onStorage(event: StorageEvent) {
    if (!event.key || event.key === favoritesStorageKey.value) revision.value++;
  }
  onMounted(() => window.addEventListener('storage', onStorage));
  onBeforeUnmount(() => window.removeEventListener('storage', onStorage));
  return { isFavorite, toggleFavorite, favoriteSlugs };
}
