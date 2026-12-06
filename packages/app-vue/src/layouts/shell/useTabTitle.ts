import {
  computed,
  inject,
  onActivated,
  onDeactivated,
  watch,
  type InjectionKey,
  type Ref,
} from 'vue';
import { useRoute } from 'vue-router';
import { getActivePinia } from 'pinia';
import { useAppShellStore, type BusinessTab } from './useAppShellStore';

/**
 * Resolve a tab title at render time.
 *
 * Module tabs carry an i18n key so the active locale decides the label; object
 * tabs carry the object name as data and are returned verbatim.
 */
export function resolveTabTitle(
  tab: Pick<BusinessTab, 'title' | 'titleKey'>,
  translate: (key: string) => string,
): string {
  return tab.titleKey ? translate(tab.titleKey) : tab.title;
}

export const BusinessTabIdKey: InjectionKey<string> = Symbol('BusinessTabId');

/** Treat the host tab's ID and route as the title's owner, never another active tab. */
export function useTabObjectTitle(title: Ref<string | null | undefined>): void {
  const ownerId = inject(BusinessTabIdKey, null);
  if (!ownerId || !getActivePinia()) return;
  const store = useAppShellStore();
  const route = useRoute();
  const ownedRoute = computed(() => store.tabs.find((tab) => tab.id === ownerId)?.route);
  let active = true;
  const publish = () => {
    if (active && store.activeTabId === ownerId && ownedRoute.value === route.fullPath) {
      store.setTabTitle(ownerId, title.value ?? null);
    }
  };
  watch([title, ownedRoute, () => route.fullPath, () => store.activeTabId], publish, {
    immediate: true,
  });
  onActivated(() => {
    active = true;
    publish();
  });
  onDeactivated(() => {
    active = false;
  });
}
