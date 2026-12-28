import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_MEMORY_POLICY,
  MemoryPolicySchema,
  resolveMemoryPolicyTimings,
  type DesktopPerformancePatch,
  type DesktopPerformanceSnapshot,
  type DesktopPerformanceUpdate,
  type MemoryPolicy,
} from '@memoflow/desktop-contracts';

interface DesktopPerformanceFile {
  version: 1;
  memoryPolicy: MemoryPolicy;
}

/**
 * Device-local desktop memory/lifecycle strategy.
 *
 * Defaults to `balanced`. Persisted outside any Profile so a locked or switched
 * Profile cannot change the host policy. Updates take effect immediately for
 * new timers and reschedule timers already running; pages are never destroyed
 * synchronously by a policy change.
 */
export class DesktopPerformanceSettings {
  private memoryPolicy: MemoryPolicy;
  private readonly listeners = new Set<(snapshot: DesktopPerformanceSnapshot) => void>();

  constructor(private readonly filePath: string) {
    this.memoryPolicy = this.read();
  }

  get snapshot(): DesktopPerformanceSnapshot {
    return {
      memoryPolicy: this.memoryPolicy,
      timings: resolveMemoryPolicyTimings(this.memoryPolicy),
    };
  }

  get policy(): MemoryPolicy {
    return this.memoryPolicy;
  }

  subscribe(listener: (snapshot: DesktopPerformanceSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  update(patch: DesktopPerformancePatch): DesktopPerformanceUpdate {
    let success = true;
    const next = patch.memoryPolicy ?? this.memoryPolicy;
    if (next !== this.memoryPolicy) {
      try {
        this.write(next);
        this.memoryPolicy = next;
      } catch {
        success = false;
      }
    }
    const snapshot = this.snapshot;
    if (success) for (const listener of this.listeners) listener(snapshot);
    return { success, snapshot };
  }

  private read(): MemoryPolicy {
    if (!existsSync(this.filePath)) return DEFAULT_MEMORY_POLICY;
    try {
      const value: unknown = JSON.parse(readFileSync(this.filePath, 'utf8'));
      const parsed = MemoryPolicySchema.safeParse(
        (value as { memoryPolicy?: unknown } | null)?.memoryPolicy,
      );
      if (parsed.success) return parsed.data;
      console.warn('Desktop performance policy invalid; using default');
    } catch {
      console.warn('Desktop performance policy unreadable; using default');
    }
    return DEFAULT_MEMORY_POLICY;
  }

  private write(policy: MemoryPolicy): void {
    const payload: DesktopPerformanceFile = { version: 1, memoryPolicy: policy };
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    writeFileSync(`${this.filePath}.tmp`, JSON.stringify(payload), 'utf8');
    renameSync(`${this.filePath}.tmp`, this.filePath);
  }
}
