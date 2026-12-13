import {
  PluginSelectionEntitySchema,
  type PluginSelectionEntity,
  type PluginSelectionSnapshot,
  type PluginSelectionUpdate,
} from '@memoflow/plugin-contracts';

const keyOf = (entity: Pick<PluginSelectionEntity, 'kind' | 'id'>) => `${entity.kind}:${entity.id}`;

/**
 * Host-owned "currently selected" set for plugin `:selected` capabilities.
 *
 * Two independent sources feed it, each with its own removal suppression:
 * the AI-chat composer (explicit slash-command references) and the object open
 * in the business panel. Closing the panel or deselecting a reference ends its
 * suppression, so the same entity can be selected or opened again later; while
 * its source still holds it, a user removal sticks.
 */
export class PluginSelectionStore {
  private composer: PluginSelectionEntity[] = [];
  private panel: PluginSelectionEntity | null = null;
  private readonly suppressedComposer = new Set<string>();
  private readonly suppressedPanel = new Set<string>();
  private readonly listeners = new Set<(snapshot: PluginSelectionSnapshot) => void>();
  private revision = 0;

  constructor(readonly identityId?: string) {}

  /**
   * Applies one renderer update. Each half is a full snapshot of its source,
   * so the two sources never overwrite each other.
   */
  update(raw: PluginSelectionUpdate): void {
    const composer = raw.composer.map((entity) => PluginSelectionEntitySchema.parse(entity));
    const panel = raw.panel === null ? null : PluginSelectionEntitySchema.parse(raw.panel);
    const composerKeys = new Set(composer.map(keyOf));
    // A removed composer entry that left the composer was deselected by the
    // user; selecting it again is a new selection and must re-add it.
    for (const key of [...this.suppressedComposer])
      if (!composerKeys.has(key)) this.suppressedComposer.delete(key);
    this.composer = composer;

    if (panel === null) {
      // Closing the panel ends its suppression: reopening is an explicit
      // open again, matching "re-open re-adds".
      if (this.panel) this.suppressedPanel.delete(keyOf(this.panel));
      this.panel = null;
    } else {
      const key = keyOf(panel);
      if (!this.panel || keyOf(this.panel) !== key) this.suppressedPanel.delete(key);
      this.panel = panel;
    }
    this.publishIfChanged();
  }

  /** User removal from the effective set; sticks until the source re-selects. */
  remove(entity: Pick<PluginSelectionEntity, 'kind' | 'id'>): void {
    const key = keyOf(entity);
    if (this.composer.some((item) => keyOf(item) === key)) this.suppressedComposer.add(key);
    if (this.panel && keyOf(this.panel) === key) this.suppressedPanel.add(key);
    this.publishIfChanged();
  }

  snapshot(): PluginSelectionSnapshot {
    const entities: PluginSelectionEntity[] = [];
    const seen = new Set<string>();
    for (const entity of this.composer) {
      const key = keyOf(entity);
      if (this.suppressedComposer.has(key) || seen.has(key)) continue;
      seen.add(key);
      entities.push(entity);
    }
    if (this.panel) {
      const key = keyOf(this.panel);
      if (!this.suppressedPanel.has(key) && !seen.has(key)) entities.push(this.panel);
    }
    return { revision: this.revision, entities };
  }

  selectedKnowledgeDocumentIds(): ReadonlySet<string> {
    return new Set(
      this.snapshot()
        .entities.filter((entity) => entity.kind === 'knowledge_document')
        .map((entity) => entity.id),
    );
  }

  selectedGoalIds(): ReadonlySet<string> {
    return new Set(
      this.snapshot()
        .entities.filter((entity) => entity.kind === 'goal')
        .map((entity) => entity.id),
    );
  }

  subscribe(listener: (snapshot: PluginSelectionSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private publishIfChanged(): void {
    const snapshot = this.snapshot();
    const signature = JSON.stringify(snapshot.entities);
    if (signature === this.lastSignature) return;
    this.lastSignature = signature;
    this.revision += 1;
    const published = { ...snapshot, revision: this.revision };
    for (const listener of this.listeners) listener(published);
  }

  private lastSignature = '[]';
}
