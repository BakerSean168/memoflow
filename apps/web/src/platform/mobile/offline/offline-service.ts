import { createLazyService } from '../../lazy-service';
import { getWebRuntime, isGuestRuntime } from '../runtime';

export class OfflineLocalRuntimeUnavailableError extends Error {
  constructor(member: PropertyKey) {
    super(`Guest local runtime unavailable for ${String(member)}`);
    this.name = 'OfflineLocalRuntimeUnavailableError';
  }
}

export function createOfflineService<T extends object>(
  loadHttp: () => Promise<T>,
  getLocal: () => T | null | undefined,
): T {
  const http = createLazyService(loadHttp);
  return new Proxy(http, {
    get(_target, property) {
      if (property === 'then' || typeof property === 'symbol') return undefined;
      return (...args: unknown[]) => {
        const local = getLocal();
        let client: T;
        if (local !== null && local !== undefined) {
          client = local;
        } else if (isGuestRuntime(getWebRuntime())) {
          // Guest mode never falls back to the HTTP client: local initialization
          // failure is surfaced as an explicit fault instead.
          throw new OfflineLocalRuntimeUnavailableError(property);
        } else {
          client = http;
        }
        const method: unknown = Reflect.get(client, property);
        if (typeof method !== 'function') {
          throw new TypeError(`Offline service member ${property} is not callable`);
        }
        return Reflect.apply(method, client, args);
      };
    },
  });
}
