/**
 * Capacitor runtime detection (issue #1687, M1-A).
 *
 * The bundled client is the same `apps/web` build loaded from the APK under the
 * `https://localhost` origin. Capacitor injects `window.Capacitor` natively, so
 * detection never imports `@capacitor/core` into the plain web bundle.
 */
export interface CapacitorGlobal {
  readonly isNativePlatform?: () => boolean;
  readonly getPlatform?: () => string;
  readonly Plugins?: Record<string, unknown>;
}

export function getCapacitorGlobal(): CapacitorGlobal | undefined {
  if (typeof globalThis === 'undefined') return undefined;
  return (globalThis as { Capacitor?: CapacitorGlobal }).Capacitor;
}

/** True only inside a real Android/iOS Capacitor shell, never in a browser tab. */
export function isCapacitorNative(): boolean {
  const capacitor = getCapacitorGlobal();
  try {
    return capacitor?.isNativePlatform?.() === true;
  } catch {
    return false;
  }
}
