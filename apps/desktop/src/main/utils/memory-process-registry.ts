import type { MemoryProcessCategory } from '@memoflow/desktop-contracts';

export interface WebContentsProcessLike {
  readonly id: number;
  getOSProcessId?: () => number;
  isDestroyed?: () => boolean;
}

interface RegisteredMemoryProcess {
  category: MemoryProcessCategory;
  role: string;
  getPid: () => number | undefined;
  isDestroyed: () => boolean;
}

export interface RegisteredMemoryProcessSnapshot {
  category: MemoryProcessCategory;
  role: string;
  pid: number;
}

const registered = new Map<number, RegisteredMemoryProcess>();

/**
 * Associate a WebContents renderer with a memory category without retaining
 * page content. Returns an idempotent disposer so a late close cannot detach a
 * newer registration that reused the same id.
 */
export function registerMemoryWebContents(
  web: WebContentsProcessLike,
  category: MemoryProcessCategory,
  role: string,
): () => void {
  const entry: RegisteredMemoryProcess = {
    category,
    role,
    getPid: () => {
      if (web.isDestroyed?.()) return undefined;
      const pid = web.getOSProcessId?.();
      return typeof pid === 'number' && pid > 0 ? pid : undefined;
    },
    isDestroyed: () => web.isDestroyed?.() === true,
  };
  registered.set(web.id, entry);
  return () => {
    if (registered.get(web.id) === entry) registered.delete(web.id);
  };
}

export function snapshotRegisteredMemoryProcesses(): RegisteredMemoryProcessSnapshot[] {
  const result: RegisteredMemoryProcessSnapshot[] = [];
  for (const [id, entry] of registered) {
    if (entry.isDestroyed()) {
      registered.delete(id);
      continue;
    }
    const pid = entry.getPid();
    if (pid) result.push({ category: entry.category, role: entry.role, pid });
  }
  return result;
}

/** Test-only reset between cases. */
export function clearRegisteredMemoryProcesses(): void {
  registered.clear();
}
