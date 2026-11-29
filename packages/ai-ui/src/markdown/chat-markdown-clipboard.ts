/**
 * Clipboard helpers for chat Markdown actions.
 *
 * Copying stays inside the user's click so browsers keep the transient
 * activation; the rendered DOM, not the source text, is the serialization
 * input because blocks can be highlighted or wrapped.
 */

function tableCellText(cell: Element): string {
  return (cell.textContent ?? '').replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');
}

function tableCellAlignment(cell: Element): string {
  const align =
    (cell instanceof HTMLElement ? cell.style.textAlign : '') || cell.getAttribute('align') || '';
  if (align === 'center') return ':---:';
  if (align === 'right') return '---:';
  if (align === 'left') return ':---';
  return '---';
}

/** Serialize a rendered table back to GitHub-flavored Markdown. */
export function serializeTableToMarkdown(table: HTMLTableElement): string {
  const rows = [...table.rows];
  const lines: string[] = [];
  let wroteSeparator = false;
  for (const row of rows) {
    const cells = [...row.children].filter(
      (cell) => cell.tagName === 'TH' || cell.tagName === 'TD',
    );
    if (cells.length === 0) continue;
    lines.push(`| ${cells.map(tableCellText).join(' | ')} |`);
    if (!wroteSeparator) {
      lines.push(`| ${cells.map(tableCellAlignment).join(' | ')} |`);
      wroteSeparator = true;
    }
  }
  return lines.join('\n');
}

/** Copy text with the async clipboard, falling back to a hidden textarea. */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the synchronous fallback.
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.append(textarea);
  textarea.select();
  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  }
  textarea.remove();
  return copied;
}
