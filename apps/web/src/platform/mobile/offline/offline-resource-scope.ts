class OfflineCleanupError extends Error {
  constructor(readonly errors: readonly unknown[]) {
    super('Mobile offline cleanup failed');
    this.name = 'OfflineCleanupError';
  }
}

/** Resources acquired during one mobile database session, released in reverse order. */
export class OfflineResourceScope {
  private readonly releases: Array<() => unknown | Promise<unknown>> = [];
  private closing: Promise<void> | null = null;
  onClosing: () => void = () => {};

  defer(release: () => unknown | Promise<unknown>): void {
    this.releases.push(release);
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = Promise.resolve().then(async () => {
      const failures: unknown[] = [];
      try {
        this.onClosing();
      } catch (cause) {
        failures.push(cause);
      }
      for (const release of this.releases.reverse()) {
        try {
          await release();
        } catch (cause) {
          failures.push(cause);
        }
      }
      this.releases.length = 0;
      if (failures.length) throw new OfflineCleanupError(failures);
    });
    return this.closing;
  }
}
