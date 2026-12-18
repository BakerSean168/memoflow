// Adapted from T3 Code f9b19a7f8 (MIT); see THIRD_PARTY_NOTICES.md.
/**
 * The composer's Markdown document model: the ProseMirror extensions that keep
 * the stored Markdown and the visible document in agreement, the serializer
 * that turns a document into Markdown, the parser that rebuilds it, and the
 * offset maps between the two.
 *
 * This module is the public facade of that model. Importers keep this one
 * stable entry point; the implementation is split by responsibility in this
 * directory:
 *
 * - `composer-doc-model.ts` — mark vocabulary, run types, node-name sets
 * - `composer-doc-block-syntax.ts` — list prefixes and code fences
 * - `composer-doc-parse.ts` — Markdown to Tiptap JSON
 * - `composer-doc-run-model.ts` — run constructors for the serializer
 * - `composer-doc-serialize.ts` — document and selection to Markdown
 * - `composer-doc-offsets.ts` — flat/Markdown/ProseMirror offset mapping
 * - `composer-list-commands.ts` — list split, lift, renumber, convert
 * - `composer-caret-edges.ts` — caret stops at styled edges
 * - `composer-doc-mark-extensions.ts` — inline mark extensions
 * - `composer-doc-block-extensions.ts` — block extensions and list
 *   normalization
 *
 * `composer-extensions.ts` assembles the extensions into the editor schema,
 * `AIFooterComposer.vue` drives them, and `composer-markdown-source.ts` shows
 * the source form. Differences from upstream are recorded in
 * `docs/internals/ai-chat-t3-port-map.md` and `THIRD_PARTY_NOTICES.md`.
 */
export {
  ComposerBoldExtension,
  ComposerCodeExtension,
  ComposerItalicExtension,
  ComposerStrikeExtension,
  surroundSelectionWithMark,
} from './composer-doc-mark-extensions';
export {
  ComposerBlockExtensions,
  ComposerCodeBlockExtension,
  ComposerListExtensions,
  ComposerTaskItemExtension,
  ComposerTaskListExtension,
} from './composer-doc-block-extensions';
export { isClosingFence, parseOpeningFence } from './composer-doc-block-syntax';
export { buildDocJson, buildTiptapContent } from './composer-doc-parse';
export type { RichDocMap, RichRun } from './composer-doc-model';
export {
  flatToMarkdown,
  flatToPm,
  markdownToFlat,
  pmToFlat,
  serializedMarkdownOffset,
} from './composer-doc-offsets';
export { convertBulletItemToTask, splitOrLiftListItem } from './composer-list-commands';
export { serializeEditorDoc, serializeSelection } from './composer-doc-serialize';
export { caretTakesMarksBefore, stepCaretAcrossStyledEdge } from './composer-caret-edges';
