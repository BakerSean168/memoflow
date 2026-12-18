// Adapted from T3 Code f9b19a7f8 (MIT); see THIRD_PARTY_NOTICES.md.
/**
 * Run constructors for the serializer: the break, blank-line, rule source and
 * list marker runs that own no document characters or advance the flat offset.
 *
 * Keeping them here leaves `composer-doc-serialize.ts` to the block walk.
 */

import type { Node as ProseMirrorNode } from '@tiptap/pm/model';

import type { RichAccumulator } from './composer-doc-model';

export function pushBreakRun(acc: RichAccumulator, position?: number): void {
  const previous = acc.runs[acc.runs.length - 1];
  const pmPos = position ?? (previous ? previous.pmPos + previous.docLen : 1);
  acc.runs.push({
    kind: 'break',
    flatStart: acc.flat,
    docLen: 1,
    mdLen: 1,
    openLen: 0,
    closeLen: 0,
    pmPos,
    mdStart: acc.md,
  });
  acc.value += '\n';
  acc.flat += 1;
  acc.md += 1;
}

export function horizontalRuleSource(block: ProseMirrorNode): string {
  const source = (block.attrs as Record<string, unknown>).source;
  return typeof source === 'string' && source ? source : '---';
}

// Blank-line runs own no document characters; offsets clamp to the start of the next block.
export function pushBlankLineRun(acc: RichAccumulator, pmPos: number): void {
  acc.runs.push({
    kind: 'prefix',
    flatStart: acc.flat,
    docLen: 0,
    mdLen: 1,
    openLen: 0,
    closeLen: 0,
    pmPos,
    mdStart: acc.md,
  });
  acc.value += '\n';
  acc.md += 1;
}

export function listItemPrefix(item: ProseMirrorNode, empty: boolean): string {
  const attrs = item.attrs as Record<string, unknown>;
  const indent = typeof attrs.indent === 'string' ? attrs.indent : '';
  if (item.type.name === 'taskItem') {
    const markerSpace = typeof attrs.markerSpace === 'string' ? attrs.markerSpace : ' ';
    const contentSpace =
      typeof attrs.contentSpace === 'string'
        ? attrs.contentSpace || (empty ? '' : ' ')
        : empty
          ? ''
          : ' ';
    return `${indent}-${markerSpace}[${attrs.checked === true ? 'x' : ' '}]${contentSpace}`;
  }
  const marker = typeof attrs.marker === 'string' && attrs.marker ? attrs.marker : '-';
  const space =
    typeof attrs.space === 'string' ? attrs.space || (empty ? '' : ' ') : empty ? '' : ' ';
  return `${indent}${marker}${space}`;
}
