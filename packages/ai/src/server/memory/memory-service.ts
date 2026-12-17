import type { MemoryServicePort, MemoryTurnPort } from '../application/ports/memory.port';
import { createMemoryBindingService } from './memory-binding-service';
import { MemoryBindingSnapshot, type MemoryServiceOptions } from './memory-bindings';
import { createMemoryDraftService } from './memory-draft-service';
import { createMemoryPreviewService } from './memory-preview-service';
import { createMemoryScope } from './memory-scope';
import { createMemoryTurnService } from './memory-turn-service';

export { MemoryBindingRecordSchema } from './memory-bindings';
export type {
  MemoryBindingRecord,
  MemoryBindingStore,
  MemoryDestination,
  MemoryOwner,
  MemoryServiceOptions,
  MemorySource,
} from './memory-bindings';

export interface MemoryService extends MemoryServicePort, MemoryTurnPort {
  /** Invalidate synchronously, then drain any durable binding commit before re-opening. */
  dispose(): Promise<void>;
}

/**
 * Compose the memory services of one Profile.
 *
 * This entry only assembles. The binding service owns the single binding
 * snapshot and the single commit coordinator, the scope owns the authorization
 * recheck and the one invalidation source of the Profile, the preview service
 * owns the pending previews, the draft service owns the prepared writes and
 * the turn service delivers previewed memory to a run.
 *
 * The entry has no driver, Electron or file system dependency: the host
 * provides the sources, the binding store and the authorization check, and
 * every collaborator stays testable on its own.
 */
export async function createMemoryService(options: MemoryServiceOptions): Promise<MemoryService> {
  const snapshot = new MemoryBindingSnapshot();
  const scope = createMemoryScope({
    profileId: options.profileId,
    identityId: options.identityId,
    sources: options.sources,
    isCurrent: options.isCurrent,
    now: options.now,
    timeoutMs: options.timeoutMs,
    snapshot,
  });
  const bindings = createMemoryBindingService({
    profileId: options.profileId,
    identityId: options.identityId,
    scope,
    snapshot,
    store: options.store,
  });
  await bindings.load();
  const previews = createMemoryPreviewService({ scope });
  const drafts = createMemoryDraftService({ scope, snapshot });
  const turn = createMemoryTurnService({ scope, previews });
  return {
    discover: bindings.discover,
    select: bindings.select,
    bind: bindings.bind,
    revoke: bindings.revoke,
    preview: previews.preview,
    prepare: drafts.prepare,
    confirm: drafts.confirm,
    cancel: drafts.cancel,
    resolve: turn.resolve,
    revalidate: turn.revalidate,
    async dispose() {
      // Invalidate first, then release the pending values and their listeners,
      // then drain the durable commit that is still in flight.
      scope.dispose();
      bindings.release();
      previews.release();
      drafts.release();
      await bindings.drain();
    },
  };
}
