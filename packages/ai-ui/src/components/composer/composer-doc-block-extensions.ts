// Adapted from T3 Code f9b19a7f8 (MIT); see THIRD_PARTY_NOTICES.md.
/**
 * Block extensions: lists, task items, code blocks, quotes, rules and headings.
 *
 * Markdown supports one paragraph followed by nested lists per item, so the
 * block chords that would nest blocks the serializer cannot write are dropped.
 * List normalization turns a literal marker the user finishes typing into a
 * real list on the next non-composition transaction, and keeps a marker still
 * under the caret literal.
 */

import {
  combineTransactionSteps,
  getChangedRanges,
  mergeAttributes,
  type Editor,
} from '@tiptap/core';
import { Blockquote } from '@tiptap/extension-blockquote';
import { CodeBlock } from '@tiptap/extension-code-block';
import { Heading } from '@tiptap/extension-heading';
import { HorizontalRule } from '@tiptap/extension-horizontal-rule';
import { BulletList, ListItem, OrderedList, TaskItem, TaskList } from '@tiptap/extension-list';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, TextSelection, type Transaction } from '@tiptap/pm/state';
import { isHistoryTransaction } from '@tiptap/pm/history';
import { canJoin, findWrapping } from '@tiptap/pm/transform';

import { parseListPrefix } from './composer-doc-block-syntax';
import { backspaceAcrossList, deleteAcrossList } from './composer-list-commands';

/**
 * Tiptap's block chords can nest blocks inside quotes that the serializer cannot write,
 * silently dropping their text from stored drafts.
 */
function withoutBlockChords<Shortcuts extends Record<string, unknown>>(
  shortcuts: Shortcuts | undefined,
  drop: readonly string[],
): Shortcuts {
  return Object.fromEntries(
    Object.entries(shortcuts ?? {}).filter(([key]) => !drop.includes(key)),
  ) as Shortcuts;
}

// Markdown supports one paragraph followed by nested lists per item.
const LIST_ITEM_CONTENT = 'paragraph list*';

/** Task lists come from `- [ ]` alone; Mod-Shift-9 would nest one in a quote. */
export const ComposerTaskListExtension = TaskList.extend({
  addKeyboardShortcuts() {
    return withoutBlockChords(this.parent?.(), ['Mod-Shift-9']);
  },
});

/** Tiptap's nesting shortcuts leave indent unchanged, so rebuilding the draft undoes them. */
const LIST_NESTING_KEYS = ['Tab', 'Shift-Tab'];

export const ComposerTaskItemExtension = TaskItem.extend({
  content: LIST_ITEM_CONTENT,
  addAttributes() {
    return {
      ...this.parent?.(),
      indent: { default: '' },
      markerSpace: { default: ' ' },
      contentSpace: { default: null },
    };
  },
  addKeyboardShortcuts() {
    return withoutBlockChords(this.parent?.(), LIST_NESTING_KEYS);
  },
}).configure({ nested: true });

export const ComposerCodeBlockExtension = CodeBlock.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      language: { default: '' },
      fence: { default: '```' },
      close: { default: '\n```' },
    };
  },
  addKeyboardShortcuts() {
    return {
      ...withoutBlockChords(this.parent?.(), ['Mod-Alt-c']),
      Backspace: () => unwrapCodeBlockAtStart(this.editor),
    };
  },
});

// Joining with the previous line would lose the fence and leave stray code lines.
function unwrapCodeBlockAtStart(editor: Editor): boolean {
  const { $from, empty } = editor.state.selection;
  if (!empty || $from.parent.type.name !== 'codeBlock' || $from.parentOffset !== 0) return false;
  const { schema } = editor.state;
  const paragraphs = $from.parent.textContent
    .split('\n')
    .map((line) => schema.nodes.paragraph!.create(null, line ? schema.text(line) : null));
  const start = $from.before();
  const tr = editor.state.tr.replaceWith(start, $from.after(), paragraphs);
  editor.view.dispatch(tr.setSelection(TextSelection.create(tr.doc, start + 1)));
  return true;
}

const ComposerListItemExtension = ListItem.extend({
  content: LIST_ITEM_CONTENT,
  addAttributes() {
    return {
      ...this.parent?.(),
      indent: { default: '' },
      marker: { default: '-' },
      space: { default: ' ' },
    };
  },
  addKeyboardShortcuts() {
    return {
      ...withoutBlockChords(this.parent?.(), LIST_NESTING_KEYS),
      // Replacing Tiptap's Backspace drops its undoInputRule, which keeps a just-typed "+ " literal.
      Backspace: () => this.editor.commands.undoInputRule() || backspaceAcrossList(this.editor),
      Delete: () => deleteAcrossList(this.editor),
    };
  },
  // ProseMirror can reuse the parent list when only an item's marker changes.
  // Item metadata lets CSS resize its gutter through CommonMark's nine-digit limit.
  renderHTML({ node, HTMLAttributes }) {
    const marker = String(node.attrs.marker);
    return [
      'li',
      mergeAttributes(HTMLAttributes, {
        'data-marker': marker,
        'data-marker-width': Math.min(marker.length, 10),
      }),
      0,
    ];
  },
});

export const ComposerListExtensions = [
  BulletList.extend({
    addProseMirrorPlugins() {
      return [
        ...(this.parent?.() ?? []),
        listNormalizationPlugin(() => this.editor.view.composing),
      ];
    },
    addKeyboardShortcuts() {
      return withoutBlockChords(this.parent?.(), ['Mod-Shift-8']);
    },
  }),
  OrderedList.extend({
    addKeyboardShortcuts() {
      return withoutBlockChords(this.parent?.(), ['Mod-Shift-7']);
    },
  }),
  ComposerListItemExtension,
];

const ComposerBlockquoteExtension = Blockquote.extend({
  content: 'paragraph+',
  addAttributes() {
    return { ...this.parent?.(), prefix: { default: '> ' } };
  },
  addKeyboardShortcuts() {
    return withoutBlockChords(this.parent?.(), ['Mod-Shift-b']);
  },
});

const ComposerHorizontalRuleExtension = HorizontalRule.extend({
  addAttributes() {
    return { ...this.parent?.(), source: { default: '---' } };
  },
  addProseMirrorPlugins() {
    return [
      ...(this.parent?.() ?? []),
      new Plugin({
        appendTransaction: (transactions, _, state) => {
          if (!transactions.some((tr) => tr.docChanged)) return null;
          if (state.doc.lastChild?.type.name !== 'horizontalRule') return null;
          return state.tr.insert(state.doc.content.size, state.schema.nodes.paragraph!.create());
        },
      }),
    ];
  },
});

const ComposerHeadingExtension = Heading.extend({
  addAttributes() {
    return { ...this.parent?.(), space: { default: ' ' } };
  },
  addKeyboardShortcuts() {
    return {};
  },
});

export const ComposerBlockExtensions = [
  ComposerBlockquoteExtension,
  ComposerHorizontalRuleExtension,
  ComposerHeadingExtension,
];

/** Only changed top-level paragraphs can acquire a literal list prefix outside an input rule. */
function listNormalizationPlugin(isComposing: () => boolean) {
  let pending = new Set<number>();
  const key = new PluginKey('composerListNormalization');
  return new Plugin({
    key,
    props: {
      handleDOMEvents: {
        // ProseMirror tags the DOM flush after compositionend as composition, so nothing else would normalize.
        compositionend(view) {
          setTimeout(() => {
            if (!view.isDestroyed && !view.composing && pending.size > 0) {
              view.dispatch(view.state.tr);
            }
          });
          return false;
        },
      },
    },
    appendTransaction(transactions, oldState, state) {
      // Tiptap's undoInputRule (Backspace right after a rule) restores the typed text on purpose.
      const undoesInputRule = oldState.plugins.some(
        (plugin) => plugin.spec.isInputRules && plugin.getState(oldState),
      );
      if (undoesInputRule || transactions.some(isHistoryTransaction)) {
        pending.clear();
        return null;
      }
      if (pending.size === 0 && !transactions.some((tr) => tr.docChanged)) return null;
      const changes = combineTransactionSteps(oldState.doc, [...transactions]);
      pending = new Set(
        [...pending].flatMap((pos) => {
          const mapped = changes.mapping.mapResult(pos, 1);
          return mapped.deleted ? [] : [mapped.pos];
        }),
      );
      for (const { newRange } of getChangedRanges(changes)) {
        state.doc.nodesBetween(newRange.from, newRange.to, (node, pos) => {
          if (node.type.name !== 'paragraph') return false;
          const parsed = parseListPrefix(paragraphText(node));
          // Typing after a marker left literal keeps it literal; only an edit reaching the marker converts.
          if (parsed && newRange.from <= pos + 1 + parsed.markerLength) pending.add(pos);
          return false;
        });
      }
      // The next non-composition transaction can normalize after the browser finishes its DOM edits.
      if (isComposing() || transactions.some((tr) => tr.getMeta('composition') != null))
        return null;

      const tr = state.tr;
      for (const pos of [...pending].sort((a, b) => b - a)) {
        pending.delete(pos);
        if (state.doc.resolve(pos).depth !== 0) continue;
        const node = state.doc.nodeAt(pos);
        if (node?.type.name !== 'paragraph') continue;
        const text = paragraphText(node);
        const parsed = parseListPrefix(text);
        // Input rules only introduce unindented top-level lists; keep the same boundary here.
        if (!parsed || parsed.prefix.indent) continue;
        const { prefix, markerLength } = parsed;
        if (
          Object.values(state.schema.marks).some((mark) => node.rangeHasMark(0, markerLength, mark))
        )
          continue;
        const active = state.selection.$from.depth === 1 && state.selection.$from.before(1) === pos;
        const content = text.slice(markerLength);
        // Keep `- ` and unfinished task markers literal while the user is entering the gesture.
        if (
          active &&
          (prefix.kind === 'task'
            ? !prefix.contentSpace
            : prefix.kind === 'bullet' &&
              prefix.marker === '-' &&
              (!content || /^\[(?:[ xX]\]?)?$/.test(content)))
        ) {
          pending.add(pos);
          continue;
        }
        if (prefix.kind !== 'task' && !prefix.space) continue;
        const listType =
          state.schema.nodes[
            prefix.kind === 'task'
              ? 'taskList'
              : prefix.kind === 'ordered'
                ? 'orderedList'
                : 'bulletList'
          ];
        if (!listType) continue;
        const attrs =
          prefix.kind === 'ordered' ? { start: Number.parseInt(prefix.marker, 10) || 1 } : {};
        const $from = tr.doc.resolve(pos + 1);
        const range = $from.blockRange();
        const wrapping = range && findWrapping(range, listType, attrs);
        if (!range || !wrapping) continue;
        tr.wrap(range, wrapping);
        tr.setNodeMarkup(
          pos + 1,
          undefined,
          prefix.kind === 'task'
            ? {
                checked: prefix.checked,
                indent: prefix.indent,
                markerSpace: prefix.markerSpace,
                contentSpace: prefix.contentSpace,
              }
            : { indent: prefix.indent, marker: prefix.marker, space: prefix.space },
        );
        tr.delete(pos + 3, pos + 3 + markerLength);
        joinCompatibleLists(tr, pos + tr.doc.nodeAt(pos)!.nodeSize);
        joinCompatibleLists(tr, pos);
      }
      pending = new Set([...pending].map((pos) => tr.mapping.map(pos, 1)));
      return tr.docChanged ? tr : null;
    },
  });
}

function paragraphText(node: ProseMirrorNode): string {
  return node.textBetween(0, node.content.size, undefined, '\ufffc');
}

/** Rebuilding from Markdown merges adjacent lists of one type whose markers share a delimiter. */
function joinCompatibleLists(tr: Transaction, pos: number): void {
  const $pos = tr.doc.resolve(pos);
  const before = $pos.nodeBefore;
  const after = $pos.nodeAfter;
  const delimiter = (list: ProseMirrorNode) =>
    String(list.firstChild?.attrs.marker ?? '').slice(-1);
  if (
    before &&
    after &&
    before.type === after.type &&
    delimiter(before) === delimiter(after) &&
    canJoin(tr.doc, pos)
  ) {
    tr.join(pos);
  }
}
