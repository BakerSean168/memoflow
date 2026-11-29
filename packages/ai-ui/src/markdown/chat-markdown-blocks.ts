/**
 * Splits streamed chat Markdown into independently renderable blocks.
 *
 * Each returned block is cut at a blank line that closes every open construct,
 * so it renders exactly as it would inside the whole message. Rendering only
 * the last block while a reply streams keeps finished blocks stable instead of
 * replacing their DOM on every token.
 *
 * Returns null when the text uses syntax that can tie blocks together; the
 * caller then renders the message as one block.
 */

// Link reference definitions are read across the whole document.
const LINK_REFERENCE_DEFINITION = /^ {0,3}\[[^\]\n]+\]:/m;
// A backtick fence's info string cannot contain a backtick; "```a```" is a code span.
const FENCE_PATTERN = /^ {0,3}(`{3,}(?![^`\n]*`)|~{3,})/;
// After a blank line these still continue the previous block.
const CONTINUATION_PATTERN = /^(?:[ \t]|>|(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$))/;
// Setext headings may span a paragraph, so leave their parsing to the whole text.
const SETEXT_UNDERLINE_PATTERN = /^ {0,3}(?:=+|-+)[ \t]*$/;
const DETAILS_TAG_PATTERN = /<\/?details\b[^>]*>/gi;

/** Cut Markdown at blank lines that close every open block, or null when it cannot be cut. */
export function splitChatMarkdownBlocks(text: string): string[] | null {
  if (!text || text.startsWith('\ufeff') || text.includes('\r')) return null;
  if (LINK_REFERENCE_DEFINITION.test(text)) return null;

  const blocks: string[] = [];
  let blockStart = 0;
  let lineStart = 0;
  let fence: string | null = null;
  let fenceIndent = 0;
  let detailsDepth = 0;
  let afterBlankLine = false;
  let afterContentLine = false;

  for (const line of text.split('\n')) {
    const opener = FENCE_PATTERN.exec(line)?.[1];
    const mayUnderline = afterContentLine;
    afterContentLine = false;

    if (fence !== null) {
      // A line left of an indented fence may end the list item holding it.
      if (/\S/.test(line.slice(0, fenceIndent))) return null;
      if (
        opener &&
        opener[0] === fence[0] &&
        opener.length >= fence.length &&
        line.trim() === opener
      ) {
        fence = null;
      }
    } else if (detailsDepth > 0) {
      // A details body keeps blank lines; nested blocks inside it stay together.
      detailsDepth = Math.max(0, detailsDepth + detailsTagDelta(line));
      afterBlankLine = false;
    } else if (line.trim() === '') {
      afterBlankLine = true;
    } else {
      if (mayUnderline && SETEXT_UNDERLINE_PATTERN.test(line)) return null;
      if (afterBlankLine && lineStart > blockStart && !CONTINUATION_PATTERN.test(line)) {
        blocks.push(text.slice(blockStart, lineStart));
        blockStart = lineStart;
      }
      afterBlankLine = false;
      afterContentLine = opener === undefined;
      fence = opener ?? null;
      if (opener) fenceIndent = line.indexOf(opener);
      detailsDepth = Math.max(0, detailsTagDelta(line));
    }

    lineStart += line.length + 1;
  }

  blocks.push(text.slice(blockStart));
  return blocks;
}

function detailsTagDelta(line: string): number {
  let delta = 0;
  for (const tag of line.match(DETAILS_TAG_PATTERN) ?? []) {
    delta += tag.startsWith('</') ? -1 : 1;
  }
  return delta;
}
