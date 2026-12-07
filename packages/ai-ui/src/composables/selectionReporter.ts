import type { ComposerContextEntity } from './types';

export type ComposerSelectionReporter = (entities: readonly ComposerContextEntity[]) => void;

const reporters = new Set<ComposerSelectionReporter>();

/**
 * Host-neutral seam: the AI composer owns the live context list (explicit
 * slash-command references plus the removable surface entity), while only a
 * desktop host can aggregate it into plugin state. The host registers a
 * reporter at bootstrap; Web simply has none and reporting is a no-op.
 */
export function registerComposerSelectionReporter(reporter: ComposerSelectionReporter): () => void {
  reporters.add(reporter);
  return () => {
    reporters.delete(reporter);
  };
}

export function reportComposerSelection(entities: readonly ComposerContextEntity[]): void {
  if (reporters.size === 0) return;
  const snapshot = entities.slice();
  for (const reporter of reporters) reporter(snapshot);
}
