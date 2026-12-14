import path from 'node:path';
import matter from 'gray-matter';
import { KnowledgeDocumentIdSchema, type LocalVaultNoteDTO } from '@memoflow/repository-contracts';
import { LocalVaultRuntimeError } from './local-vault-error';

/**
 * A leading `---` block that closes on its own line, empty blocks included. The
 * newline before the closing fence is captured so the block never keeps it.
 */
const FRONTMATTER_BLOCK = /^(\uFEFF?)---(\r?\n)(?:([\s\S]*?)(\r?\n))?^---(?=\r?\n|$)/m;

interface ParsedMarkdown {
  /** `gray-matter`'s raw data value; a frontmatter block is only a mapping when this is one. */
  data: unknown;
  body: string;
}

interface VaultMarkdown {
  frontmatter: Record<string, unknown>;
  body: string;
}

function isPlainFrontmatter(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

/**
 * Explicit options bypass gray-matter's unbounded process-global text cache.
 * Returns null when the block is not YAML at all.
 */
function parseMarkdown(markdown: string): ParsedMarkdown | null {
  try {
    const parsed = matter(markdown, {});
    return { data: parsed.data, body: parsed.content };
  } catch {
    return null;
  }
}

function matchLeadingFrontmatter(raw: string): RegExpExecArray | null {
  const match = FRONTMATTER_BLOCK.exec(raw);
  return match?.index === 0 ? match : null;
}

/**
 * The leading block an owner may extend: a `---` fence that really closes and
 * whose own bytes parse as a YAML mapping. A horizontal rule, a scalar block or
 * invalid YAML is not frontmatter, so a key must never be added to it.
 */
function readLeadingFrontmatter(raw: string): ParsedMarkdown | null {
  if (!matchLeadingFrontmatter(raw)) return null;
  const parsed = parseMarkdown(raw);
  return parsed && isPlainFrontmatter(parsed.data) ? parsed : null;
}

/**
 * Read-side parse. A malformed YAML block must not hide a note or break a Vault
 * scan, so it degrades to an empty frontmatter with the raw bytes as body — the
 * same projection the cloud engine materializes for the same file.
 */
export function parseVaultMarkdown(raw: string): VaultMarkdown {
  const parsed = parseMarkdown(raw);
  if (!parsed) return { frontmatter: {}, body: raw };
  return {
    frontmatter: isPlainFrontmatter(parsed.data) ? parsed.data : {},
    body: parsed.body,
  };
}

/**
 * Write-side parse. Only a closed leading YAML mapping is frontmatter: a
 * leading `---` that is really a horizontal rule stays body text, so a write can
 * never swallow the document into a block that was never closed. Invalid YAML is
 * the caller's input error, not a best-effort parse.
 */
export function parseWritableMarkdown(markdown: string): VaultMarkdown {
  const parsed = parseMarkdown(markdown);
  if (!parsed) {
    throw new LocalVaultRuntimeError(
      'VALIDATION_ERROR',
      'Vault note frontmatter is not valid YAML',
    );
  }
  if (!matchLeadingFrontmatter(markdown)) {
    // The opening fence is a horizontal rule: the whole document is body.
    return {
      frontmatter: {},
      body: markdown.startsWith('\uFEFF') ? markdown.slice(1) : markdown,
    };
  }
  if (!isPlainFrontmatter(parsed.data)) {
    throw new LocalVaultRuntimeError(
      'VALIDATION_ERROR',
      'Vault note frontmatter must be a YAML mapping',
    );
  }
  return { frontmatter: parsed.data, body: parsed.body };
}

interface IdentityPatch {
  patched: string;
  /** The body the patched document must parse back to. */
  body: string;
}

export function buildIdentityPatch(raw: string, documentId: string): IdentityPatch {
  const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
  const content = bom ? raw.slice(1) : raw;
  const newline = content.startsWith('---\r\n') ? '\r\n' : '\n';
  const leading = readLeadingFrontmatter(raw);
  if (leading) {
    const at = (bom ? 1 : 0) + 3 + newline.length;
    return {
      patched: `${raw.slice(0, at)}memoflow_id: ${documentId}${newline}${raw.slice(at)}`,
      body: leading.body,
    };
  }
  return {
    patched: `${bom}---${newline}memoflow_id: ${documentId}${newline}---${newline}${newline}${content}`,
    // The new block ends with one blank line, which the parser consumes.
    body: `\n${content}`,
  };
}

/**
 * Add `memoflow_id` to frontmatter without re-serializing anything else.
 *
 * An existing block is extended only when it is a legal, closed YAML mapping;
 * otherwise a complete block is prepended. Either way only one line is inserted:
 * body, existing keys, line endings and BOM survive, and the marker can never
 * open a frontmatter block that the body would be swallowed into.
 */
export function insertIdentityMarker(raw: string, documentId: string): string {
  return buildIdentityPatch(raw, documentId).patched;
}

/**
 * Reject a generated patch that would corrupt the note. Parsing the exact bytes
 * before the replace keeps a failed verification from ever reaching disk.
 */
export function assertIdentityPatch(patch: IdentityPatch, documentId: string): void {
  const parsed = parseMarkdown(patch.patched);
  const marker = parsed && isPlainFrontmatter(parsed.data) ? parsed.data['memoflow_id'] : undefined;
  if (!parsed || marker !== documentId || parsed.body !== patch.body) {
    throw new LocalVaultRuntimeError(
      'VALIDATION_ERROR',
      'Vault note frontmatter cannot carry the identity marker',
    );
  }
}

/**
 * Exact inverse of `insertIdentityMarker` for the marker line it added.
 * Used only to recognise a concurrent identity write; returns null when the
 * note does not carry the shape this runtime writes.
 */
export function removeIdentityMarker(raw: string): string | null {
  const match = matchLeadingFrontmatter(raw);
  if (!match) return null;
  const [whole, bom, newline, block] = match;
  const lines = (block ?? '').split(newline);
  const markerIndex = lines.findIndex((line) => /^memoflow_id:/.test(line));
  if (markerIndex < 0) return null;
  const rest = [...lines.slice(0, markerIndex), ...lines.slice(markerIndex + 1)];
  const after = raw.slice(whole.length);
  if (rest.every((line) => !line.trim())) {
    // The whole block was ours (no other frontmatter keys): drop it and its blank line.
    const drop = after.startsWith(`${newline}${newline}`) ? newline.length * 2 : newline.length;
    return `${bom}${after.slice(drop)}`;
  }
  return `${bom}---${newline}${rest.join(newline)}${newline}---${after}`;
}

export function readNoteIdentityMarker(raw: string): LocalVaultNoteDTO['knowledgeDocumentId'] {
  return readStableKnowledgeDocumentId(parseVaultMarkdown(raw).frontmatter);
}

export function extractOutgoingLinks(markdown: string): string[] {
  const links = new Set<string>();
  const withoutCode = markdown.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  for (const match of withoutCode.matchAll(/\[\[([^\]]+)\]\]/g)) {
    const target = match[1]?.split('|', 1)[0]?.split('#', 1)[0]?.trim();
    if (target) links.add(target);
  }
  return [...links];
}

export function extractTitle(
  relativePath: string,
  markdownBody: string,
  frontmatter: Record<string, unknown>,
) {
  if (typeof frontmatter['title'] === 'string' && frontmatter['title'].trim()) {
    return frontmatter['title'].trim();
  }
  const heading = markdownBody.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return heading || path.basename(relativePath, path.extname(relativePath));
}

export function readStableKnowledgeDocumentId(
  frontmatter: Record<string, unknown>,
): LocalVaultNoteDTO['knowledgeDocumentId'] {
  const marker = frontmatter['memoflow_id'];
  if (marker === undefined || marker === null) return null;

  const parsed = KnowledgeDocumentIdSchema.safeParse(marker);
  if (!parsed.success) {
    throw new LocalVaultRuntimeError(
      'CONFLICT',
      'Vault note contains an invalid memoflow_id marker',
    );
  }
  return parsed.data;
}

/**
 * Remove the owner-managed identity key before the owner re-applies the
 * authoritative value. A caller can never smuggle `memoflow_id` through the
 * body; the runtime rejects any value that disagrees with the target first.
 */
export function withoutIdentityMarker(
  frontmatter: Record<string, unknown>,
): Record<string, unknown> {
  const { memoflow_id: _managedIdentity, ...rest } = frontmatter;
  return rest;
}

export function extractTags(frontmatter: Record<string, unknown>): string[] {
  const value = frontmatter['tags'];
  const tags = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  return [
    ...new Set(
      tags
        .filter((item): item is string => typeof item === 'string')
        .map((tag) => tag.trim())
        .filter(Boolean),
    ),
  ];
}

export function buildExcerpt(markdownBody: string): string {
  return markdownBody
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, '$2$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}
