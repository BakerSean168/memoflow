import { createLazyService } from '../../lazy-service';

export function createOfflineService<T extends object>(
  loadHttp: () => Promise<T>,
  getLocal: () => T | null | undefined,
): T {
  const http = createLazyService(loadHttp);
  return new Proxy(http, {
    get(_target, property) {
      if (property === 'then' || typeof property === 'symbol') return undefined;
      return (...args: unknown[]) => {
        const client = getLocal() ?? http;
        return Reflect.apply(Reflect.get(client, property), client, args);
      };
    },
  });
}
