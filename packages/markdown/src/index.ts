import { fromMarkdown } from 'mdast-util-from-markdown';
import { frontmatterFromMarkdown } from 'mdast-util-frontmatter';
import { frontmatter } from 'micromark-extension-frontmatter';
import type { Options as FrontmatterOptions } from 'micromark-extension-frontmatter';

/**
 * YAML frontmatter accepts both the usual `---` closing fence and YAML's
 * explicit `...` document end marker.
 * YAML frontmatter 同时接受常用的 `---` 与 YAML 显式 `...` 结束符。
 */
const FRONTMATTER_OPTIONS: FrontmatterOptions = [
  { type: 'yaml', marker: '-' },
  { type: 'yaml', fence: { open: '---', close: '...' } },
];

const BOM = '\uFEFF';

/**
 * The kind of source slice returned by {@link chunkMarkdown}.
 * {@link chunkMarkdown} 返回的源码片段类型。
 */
export type MarkdownChunkType = 'frontmatter' | 'section';

/**
 * A source-preserving Markdown chunk. Offsets are UTF-16 code-unit positions
 * into the original source: `start` is inclusive and `end` is exclusive.
 * `content` is always the exact `source.slice(start, end)`.
 * 保留原文的 Markdown 片段。偏移量基于原始源码的 UTF-16 码元位置，
 * `start` 为闭区间、`end` 为开区间，`content` 始终等于源码切片。
 */
export interface MarkdownChunk {
  /** Standalone frontmatter or a body section grouped by headings. 独立元数据或按标题分组的正文段。 */
  readonly type: MarkdownChunkType;
  /** Inclusive UTF-16 offset of the first source character. 首个源码字符的闭区间偏移。 */
  readonly start: number;
  /** Exclusive UTF-16 offset after the last source character. 末个源码字符之后的开区间偏移。 */
  readonly end: number;
  /** 1-based first source line. 从 1 开始的起始行号。 */
  readonly startLine: number;
  /** 1-based last source line, inclusive. 从 1 开始的结束行号，闭区间。 */
  readonly endLine: number;
  /** Heading ancestry at the start of this chunk. 片段开始处的标题路径。 */
  readonly headingPath: readonly string[];
  /** Exact source slice for `[start, end)`. 与 `[start, end)` 完全对应的源码切片。 */
  readonly content: string;
}

/**
 * Controls which parts of the source are returned.
 * 控制返回源码中的哪些部分。
 */
export interface MarkdownChunkOptions {
  /**
   * Return leading YAML frontmatter as its own chunk. Context indexing keeps
   * this false; memory previews set it true so metadata stays independently
   * selectable. Defaults to false.
   * 将开头 YAML frontmatter 作为独立片段返回。上下文索引保持 false；
   * 记忆预览设为 true，使元数据可独立选择。默认 false。
   */
  readonly includeFrontmatter?: boolean;
}

interface SectionSeed {
  readonly start: number;
  readonly headingPath: readonly string[];
}

/**
 * Parse Markdown with mdast and slice it at real top-level heading boundaries.
 * Frontmatter is ignored by default. The parser never serializes Markdown and
 * never treats pseudo-headings inside fences, code blocks or HTML comments as
 * headings. TXT paragraph splitting is intentionally not handled here.
 * 使用 mdast 解析 Markdown，并按真实顶层标题边界切片。默认忽略 frontmatter，
 * 不重新序列化 Markdown；围栏、代码块或 HTML 注释中的伪标题不会被当成标题。
 * 本函数不负责 TXT 段落切分。
 *
 * @param source Original Markdown source. 原始 Markdown 源码。
 * @param options Whether to return frontmatter separately. 是否单独返回 frontmatter。
 * @returns Source slices with offsets, line numbers, heading paths and types. 含偏移、行号、标题路径与类型的源码片段。
 */
export function chunkMarkdown(source: string, options: MarkdownChunkOptions = {}): MarkdownChunk[] {
  if (typeof source !== 'string') throw new TypeError('source must be a string');

  const shift = source.startsWith(BOM) ? BOM.length : 0;
  const parsed = fromMarkdown(source.slice(shift), {
    extensions: [frontmatter(FRONTMATTER_OPTIONS)],
    mdastExtensions: [frontmatterFromMarkdown(FRONTMATTER_OPTIONS)],
  });
  const firstNode = parsed.children[0];
  const hasFrontmatter = firstNode?.type === 'yaml' && firstNode.position !== undefined;
  const frontmatterEnd =
    hasFrontmatter && firstNode.position ? shift + (firstNode.position.end.offset ?? 0) : shift;
  const bodyStart = hasFrontmatter ? advancePastLineEnding(source, frontmatterEnd) : shift;

  const chunks: MarkdownChunk[] = [];
  if (hasFrontmatter && options.includeFrontmatter === true) {
    const end = bodyStart;
    const content = source.slice(0, end);
    chunks.push({
      type: 'frontmatter',
      start: 0,
      end,
      startLine: 1,
      endLine: 1 + countLineBreaks(content),
      headingPath: [],
      content,
    });
  }

  const bodyOrigin = hasFrontmatter ? bodyStart : 0;
  const seeds = sectionSeeds(source, parsed.children, shift, bodyOrigin, hasFrontmatter);
  const sections: SectionSeed[] = [];
  for (let index = 0; index < seeds.length; index++) {
    const seed = seeds[index];
    const end =
      index + 1 < seeds.length
        ? stripTrailingLineEnding(source, seeds[index + 1].start)
        : source.length;
    if (end <= seed.start) continue;
    sections.push({ start: seed.start, headingPath: seed.headingPath });
  }

  const firstWithContent = sections.findIndex((section, index) => {
    const end =
      index + 1 < sections.length
        ? stripTrailingLineEnding(source, sections[index + 1].start)
        : source.length;
    return source.slice(section.start, end).trim().length > 0;
  });
  if (firstWithContent === -1) return chunks;

  const startIndex = firstWithContent;
  const mergedStart = sections[0].start;
  for (let index = startIndex; index < sections.length; index++) {
    const start =
      index === startIndex ? Math.min(mergedStart, sections[index].start) : sections[index].start;
    const end =
      index + 1 < sections.length
        ? stripTrailingLineEnding(source, sections[index + 1].start)
        : source.length;
    if (end <= start) continue;
    const content = source.slice(start, end);
    if (content.trim().length === 0) continue;
    chunks.push({
      type: 'section',
      start,
      end,
      startLine: 1 + countLineBreaks(source.slice(0, start)),
      endLine: 1 + countLineBreaks(source.slice(0, start)) + countLineBreaks(content),
      headingPath: sections[index].headingPath,
      content,
    });
  }
  return chunks;
}

function sectionSeeds(
  source: string,
  children: readonly import('mdast').RootContent[],
  shift: number,
  bodyOrigin: number,
  hasFrontmatter: boolean,
): SectionSeed[] {
  const seeds: SectionSeed[] = [];
  const headingPath: Array<string | undefined> = [];
  let sawHeading = false;

  for (const node of children) {
    if (!node.position) continue;
    if (hasFrontmatter && node.type === 'yaml' && !sawHeading) continue;
    if (node.type !== 'heading') continue;
    const offset = shift + (node.position.start.offset ?? 0);
    const start = Math.max(bodyOrigin, lineStartOffset(source, offset));
    headingPath.length = Math.max(0, node.depth - 1);
    headingPath[node.depth - 1] = headingText(source, node, shift);
    seeds.push({ start, headingPath: headingPath.filter((part): part is string => !!part) });
    sawHeading = true;
  }

  if (!seeds.length || seeds[0].start > bodyOrigin) {
    seeds.unshift({ start: bodyOrigin, headingPath: [] });
  }
  return seeds;
}

function headingText(source: string, node: import('mdast').Heading, shift: number): string {
  const first = node.children[0];
  const last = node.children[node.children.length - 1];
  if (!first?.position || !last?.position) return '';
  const start = shift + (first.position.start.offset ?? 0);
  const end = shift + (last.position.end.offset ?? 0);
  return source.slice(start, end).trim();
}

function lineStartOffset(source: string, offset: number): number {
  let index = offset - 1;
  while (index >= 0 && source[index] !== '\n' && source[index] !== '\r') index--;
  return index + 1;
}

function advancePastLineEnding(source: string, offset: number): number {
  if (source.startsWith('\r\n', offset)) return offset + 2;
  if (source[offset] === '\r' || source[offset] === '\n') return offset + 1;
  return offset;
}

function stripTrailingLineEnding(source: string, end: number): number {
  if (end > 0 && source[end - 1] === '\n') {
    return end > 1 && source[end - 2] === '\r' ? end - 2 : end - 1;
  }
  if (end > 0 && source[end - 1] === '\r') return end - 1;
  return end;
}

function countLineBreaks(value: string): number {
  return value.match(/\r\n|\r|\n/gu)?.length ?? 0;
}
