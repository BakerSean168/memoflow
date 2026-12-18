// Adapted from T3 Code f9b19a7f8 (MIT); see THIRD_PARTY_NOTICES.md.
/**
 * The composer document model: mark vocabulary, the serialization run types and
 * the ProseMirror node-name sets the serializer and list commands share.
 *
 * A run records where characters sit in three coordinate spaces at once (flat
 * document offset, Markdown offset, ProseMirror position). The serializer fills
 * runs in and `composer-doc-offsets.ts` maps between the spaces.
 */

import type { RichTextMark } from './composer-rich-text';

export const MARK_NESTING_ORDER: RichTextMark[] = ['strike', 'bold', 'italic', 'code'];

export const MARK_TO_TIPTAP: Record<RichTextMark, string> = {
  bold: 'bold',
  italic: 'italic',
  strike: 'strike',
  code: 'code',
};

export const TIPTAP_TO_MARK: Record<string, RichTextMark> = {
  bold: 'bold',
  italic: 'italic',
  strike: 'strike',
  code: 'code',
};

export interface RichRun {
  kind: 'text' | 'token' | 'break' | 'prefix';
  /** Flat document offset (atoms count 1, markers excluded). */
  flatStart: number;
  docLen: number;
  /** Markdown length (tokens expand to their source). */
  mdLen: number;
  openLen: number;
  closeLen: number;
  pmPos: number;
  mdStart: number;
  nodeName?: string;
}

// Shared by every caller that serializes the same doc, so it must not be mutated.
export interface RichDocMap {
  readonly value: string;
  readonly runs: ReadonlyArray<Readonly<RichRun>>;
  readonly docLength: number;
}

export interface RichAccumulator {
  runs: RichRun[];
  value: string;
  flat: number;
  md: number;
}

export const LIST_NODE_NAMES = new Set(['taskList', 'bulletList', 'orderedList']);
export const LIST_ITEM_NODE_NAMES = new Set(['taskItem', 'listItem']);
