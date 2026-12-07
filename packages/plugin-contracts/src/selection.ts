import { z } from 'zod';

/**
 * Host-owned "currently selected" set. The host aggregates the two sources the
 * user ruled on (explicit AI-chat references and the object open in the
 * business panel); plugins may only read it, never widen it.
 *
 * The set is transport metadata, not business data: it carries entity identity
 * and a display label, never content, paths or handles.
 */

/** Entity kinds the current host surfaces can select today. */
export const PLUGIN_SELECTION_ENTITY_KINDS = [
  'goal',
  'key_result',
  'task',
  'knowledge_document',
  'knowledge_source',
  'planner_window',
  'routine',
  'notification',
  'conversation',
] as const;

export const PluginSelectionEntitySchema = z
  .object({
    kind: z.enum(PLUGIN_SELECTION_ENTITY_KINDS),
    id: z.string().trim().min(1).max(512),
    label: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
export type PluginSelectionEntity = z.infer<typeof PluginSelectionEntitySchema>;

export const PluginSelectionSnapshotSchema = z
  .object({
    /** Monotonic host revision; a consumer can drop out-of-order snapshots. */
    revision: z.number().int().nonnegative(),
    entities: z.array(PluginSelectionEntitySchema).max(64),
  })
  .strict();
export type PluginSelectionSnapshot = z.infer<typeof PluginSelectionSnapshotSchema>;

/**
 * Renderer → Main update. Each source is a full snapshot of its own half so a
 * composer change can never erase the open panel object and vice versa.
 */
export const PluginSelectionUpdateSchema = z
  .object({
    composer: z.array(PluginSelectionEntitySchema).max(64),
    panel: PluginSelectionEntitySchema.nullable(),
  })
  .strict();
export type PluginSelectionUpdate = z.infer<typeof PluginSelectionUpdateSchema>;

/** Main → renderer → plugin frame push when the effective set changes. */
export const PLUGIN_UI_SELECTION_EVENT = 'selectionChanged';

export const PluginUiSelectionChangedEventSchema = z
  .object({
    event: z.literal(PLUGIN_UI_SELECTION_EVENT),
    selection: PluginSelectionSnapshotSchema,
  })
  .strict();
export type PluginUiSelectionChangedEvent = z.infer<typeof PluginUiSelectionChangedEventSchema>;
