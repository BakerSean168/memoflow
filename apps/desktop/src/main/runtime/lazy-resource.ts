/**
 * Per-Profile lazy resource primitive.
 *
 * Started modules stay eager; only features proven to be optional and free of
 * background duties use this primitive. `ensure()` is single-flight, clears a
 * failed initialization so a later call can retry, and `dispose()` invalidates
 * an in-flight initialization so a Profile switch/lock cannot retain or adopt
 * a stale instance. The disposed resource is one-shot: a reopened Profile gets
 * a fresh resource instead of reusing the released one.
 *
 * 按 Profile 的延迟资源原语：并发首次访问只初始化一次，失败后可重试；
 * dispose 会作废进行中的初始化，避免 Profile 切换/锁定后保留或复用旧实例；
 * 释放后的资源是一次性的，二次打开会创建新资源。
 */

import { createLogger } from '@memoflow/utils/logger';

const logger = createLogger('LazyResource');

export class LazyResourceDisposedError extends Error {
  readonly code = 'LAZY_RESOURCE_DISPOSED';

  constructor(readonly resourceName: string) {
    super(`Lazy resource "${resourceName}" was released`);
    this.name = 'LazyResourceDisposedError';
  }
}

export interface LazyResource<T> {
  readonly name: string;
  ensure(): Promise<T>;
  peek(): T | null;
  isReady(): boolean;
  dispose(): Promise<void>;
}

export interface CreateLazyResourceOptions<T> {
  readonly name: string;
  readonly create: () => Promise<T> | T;
  readonly dispose?: (value: T) => Promise<void> | void;
  readonly onFirstUse?: (info: { readonly name: string; readonly durationMs: number }) => void;
}

interface PendingInitialization<T> {
  readonly promise: Promise<T>;
  readonly reject: (error: unknown) => void;
  readonly settled: Promise<void>;
}

/**
 * Creates a lazy resource with single-flight initialization, retryable
 * failures and generation-safe disposal.
 * 创建延迟资源：单飞初始化、失败可重试、释放时按代际作废旧初始化。
 */
export function createLazyResource<T>(options: CreateLazyResourceOptions<T>): LazyResource<T> {
  const { name, create, dispose, onFirstUse } = options;
  let state: 'idle' | 'loading' | 'ready' | 'disposed' = 'idle';
  let generation = 0;
  let value: T | null = null;
  let pending: PendingInitialization<T> | null = null;
  let disposal: Promise<void> | null = null;

  const disposeAbandoned = async (instance: T): Promise<void> => {
    if (!dispose) return;
    try {
      await dispose(instance);
    } catch (error) {
      logger.warn(`Failed to dispose abandoned lazy resource ${name}`, { error });
    }
  };

  async function ensure(): Promise<T> {
    if (state === 'disposed') throw new LazyResourceDisposedError(name);
    if (state === 'ready' && value !== null) return value;
    if (pending) return pending.promise;

    state = 'loading';
    const startedAt = performance.now();
    const currentGeneration = generation;
    let resolveOuter!: (instance: T) => void;
    let rejectOuter!: (error: unknown) => void;
    const outer = new Promise<T>((resolve, reject) => {
      resolveOuter = resolve;
      rejectOuter = reject;
    });
    let markSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      markSettled = resolve;
    });
    const entry: PendingInitialization<T> = { promise: outer, reject: rejectOuter, settled };
    pending = entry;

    const tracked = Promise.resolve()
      .then(() => create())
      .then(
        async (created) => {
          if (state === 'disposed' || generation !== currentGeneration) {
            await disposeAbandoned(created);
            return;
          }
          if (pending === entry) pending = null;
          state = 'ready';
          value = created;
          resolveOuter(created);
          try {
            onFirstUse?.({
              name,
              durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
            });
          } catch (error) {
            logger.warn(`Lazy resource ${name} first-use observer failed`, { error });
          }
        },
        (error) => {
          if (pending === entry) pending = null;
          if (state !== 'disposed' && generation === currentGeneration) {
            state = 'idle';
            rejectOuter(error);
          }
        },
      )
      .finally(() => {
        markSettled();
      });
    // The outer promise carries the failure to callers; keep the internal
    // settlement chain from surfacing an unhandled rejection.
    void tracked.catch(() => undefined);
    return outer;
  }

  function disposeResource(): Promise<void> {
    if (disposal) return disposal;
    state = 'disposed';
    generation += 1;
    const currentPending = pending;
    pending = null;
    const held = value;
    value = null;
    if (currentPending) currentPending.reject(new LazyResourceDisposedError(name));
    disposal = (async () => {
      try {
        if (held !== null && dispose) await dispose(held);
      } finally {
        await currentPending?.settled;
      }
    })();
    return disposal;
  }

  return {
    name,
    ensure,
    peek() {
      return state === 'ready' ? value : null;
    },
    isReady() {
      return state === 'ready';
    },
    dispose: disposeResource,
  };
}

/**
 * Wraps an async-ensured object so each method call initializes the target on
 * first use and forwards to the resolved instance.
 * 创建方法代理：首次调用时才确保目标实例并转发方法。
 */
export function createLazyMethodProxy<T extends object>(ensure: () => Promise<T>): T {
  return new Proxy({} as T, {
    get(_target, property) {
      if (property === 'then') return undefined;
      return (...args: unknown[]) =>
        ensure().then((instance) => {
          const member = Reflect.get(instance, property, instance) as unknown;
          if (typeof member !== 'function') {
            throw new TypeError(`Lazy proxy member "${String(property)}" is not callable`);
          }
          return member.apply(instance, args);
        });
    },
  });
}
