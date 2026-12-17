import { MEMORY_MAX_TTL_MS, MemoryFailureSchema, type MemoryFailure } from '@memoflow/ai-contracts';

class Rejected extends Error {
  constructor(readonly status: MemoryFailure['status']) {
    super(status);
  }
}

export function reject(status: MemoryFailure['status']): never {
  throw new Rejected(status);
}

export function failure(error: unknown): MemoryFailure {
  return { status: error instanceof Rejected ? error.status : 'failed' };
}

/** One call boundary for every operation: any refusal becomes a public failure. */
export async function protect<T>(run: () => Promise<T>): Promise<T | MemoryFailure> {
  try {
    return await run();
  } catch (error) {
    return failure(error);
  }
}

export function checkResult<T extends { status: string }>(result: T): Exclude<T, MemoryFailure> {
  const parsed = MemoryFailureSchema.safeParse(result);
  if (parsed.success) reject(parsed.data.status);
  if (result.status !== 'ok') reject('failed');
  return result as Exclude<T, MemoryFailure>;
}

/** Race even adapters that ignore cancellation. Check again before the next
 * dispatch and before exposing the result. Never propagate provider exceptions. */
export async function invoke<T>(
  signal: AbortSignal,
  check: () => void,
  call: () => Promise<T> | T,
): Promise<T> {
  check();
  let stop: () => void;
  const interrupted = new Promise<never>((_, fail) => {
    stop = () => fail(new Error('interrupted'));
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([call(), interrupted]);
  } finally {
    signal.removeEventListener('abort', stop!);
    check();
  }
}

export interface Lifetime {
  issuedAt: number;
  expiresAt: number;
}

export function lifetime(now: number): Lifetime {
  return { issuedAt: now, expiresAt: now + MEMORY_MAX_TTL_MS };
}

export function checkTime(value: Lifetime, now: number) {
  if (now < value.issuedAt || now >= value.expiresAt) reject('expired');
}

/** Pending values of one store. A Profile never holds more than this many
 * pending selections, previews or drafts at the same time. */
export const MEMORY_TEMPORARY_CAPACITY = 256;

/**
 * Pending values with an explicit lifetime, released on expiry, on request
 * cancellation and when their owning scope is invalidated.
 *
 * Evaluated against `@isaacs/ttlcache` for #1671. The library offers `maxSize`
 * and lazy expiry, but neither of the two properties this store actually needs:
 * an `AbortSignal` per entry for immediate revocation, and expiry driven by the
 * injected authorization clock. Bridging both would re-create the same
 * per-entry listener and timer bookkeeping, so the library would add a runtime
 * dependency and a lockfile change without removing code. The explicit
 * `checkTime()` grant checks stay authoritative; this store only carries values
 * until they expire. The capacity limit below replaces the library's `maxSize`.
 */
export class Temporary<T extends Lifetime> {
  private readonly entries = new Map<string, { value: T; remove: () => void }>();

  constructor(private readonly capacity: number = MEMORY_TEMPORARY_CAPACITY) {}

  put(key: string, value: T, signal: AbortSignal) {
    this.delete(key);
    if (signal.aborted) return;
    if (this.entries.size >= this.capacity) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.delete(oldest.value);
    }
    const remove = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', remove);
      this.entries.delete(key);
    };
    const timer = setTimeout(remove, value.expiresAt - value.issuedAt);
    timer.unref();
    signal.addEventListener('abort', remove, { once: true });
    this.entries.set(key, { value, remove });
  }

  get(key: string): T {
    return this.entries.get(key)?.value ?? reject('expired');
  }

  delete(key: string) {
    this.entries.get(key)?.remove();
  }

  /** Pending values still held by this store. */
  get size(): number {
    return this.entries.size;
  }

  /** Release every pending value with its listener and timer. */
  release() {
    for (const entry of [...this.entries.values()]) entry.remove();
  }
}
