import { computed } from 'vue';
import { useSettingUiHost } from '../setting-ui-host';

/**
 * Resolve the active server-state identity scope defensively so components
 * remain testable under minimal desktop host fixtures that omit platform hooks.
 */
export function useSettingIdentityScope() {
  const host = useSettingUiHost();
  const resolveScope = host.useServerStateIdentityScope?.();
  return computed(() => resolveScope?.() ?? '');
}
