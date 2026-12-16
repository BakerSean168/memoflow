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

/** Timers also clear sensitive values when there are no subsequent calls. */
export class Temporary<T extends Lifetime> {
  private readonly entries = new Map<string, { value: T; remove: () => void }>();

  put(key: string, value: T, signal: AbortSignal) {
    this.delete(key);
    if (signal.aborted) return;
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
}
