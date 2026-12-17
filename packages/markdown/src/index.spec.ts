import { describe, expect, it } from 'vitest';
import { chunkMarkdown } from './index';

function expectSourceRanges(source: string) {
  for (const chunk of chunkMarkdown(source, { includeFrontmatter: true })) {
    expect(chunk.content).toBe(source.slice(chunk.start, chunk.end));
    const lines = source.split('\n');
    const lastLine = chunk.content.endsWith('\n') ? chunk.endLine - 1 : chunk.endLine;
    const lineSlice = lines.slice(chunk.startLine - 1, lastLine).join('\n');
    expect(chunk.content.endsWith('\n') ? `${lineSlice}\n` : lineSlice).toBe(chunk.content);
  }
}

describe('chunkMarkdown', () => {
  it('keeps real Markdown structure, fences, HTML comments, Setext headings and ranges intact', () => {
    const source = [
      '---',
      'title: "上下文 😀"',
      '...',
      '# 项目',
      '',
      '正文 [链接](https://example.com) ![图](image.png)',
      '',
      '````markdown',
      '```',
      '# 伪标题',
      '```',
      '````',
      '',
      '<!--',
      '# 注释伪标题',
      '-->',
      '',
      'Setext 标题',
      '------------',
      '',
      '- 列表一',
      '- 列表二',
      '',
      '| 列 | 值 |',
      '| --- | --- |',
      '| a | 1 |',
      '',
      '### 跳级标题',
      '',
      '结尾 😀',
    ].join('\n');

    const chunks = chunkMarkdown(source, { includeFrontmatter: true });
    expect(chunks.map((chunk) => chunk.type)).toEqual([
      'frontmatter',
      'section',
      'section',
      'section',
    ]);
    expect(chunks.map((chunk) => chunk.headingPath)).toEqual([
      [],
      ['项目'],
      ['项目', 'Setext 标题'],
      ['项目', 'Setext 标题', '跳级标题'],
    ]);
    expect(chunks[0].content).toBe('---\ntitle: "上下文 😀"\n...\n');
    expect(chunks.every((chunk) => chunk.content === source.slice(chunk.start, chunk.end))).toBe(
      true,
    );
    expect(chunks.some((chunk) => chunk.headingPath.some((part) => part.includes('伪标题')))).toBe(
      false,
    );
    expect(chunks[1].content).toContain('````markdown');
    expect(chunks[1].content).toContain('# 注释伪标题');
    expect(chunks[2].content.startsWith('Setext 标题\n------------')).toBe(true);
    expectSourceRanges(source);
    expectSourceRanges(source.replaceAll('\n', '\r\n'));
  });

  it('accepts BOM, CRLF, Chinese text and both YAML closing fences', () => {
    for (const close of ['---', '...']) {
      const frontmatter = `\uFEFF---\r\ntitle: 记忆 😀\r\n${close}\r\n`;
      const body = '# 主题\r\n正文 😀\r\n\r\n## 子题\r\nmore';
      const source = frontmatter + body;

      const withFrontmatter = chunkMarkdown(source, { includeFrontmatter: true });
      expect(withFrontmatter[0]).toMatchObject({
        type: 'frontmatter',
        start: 0,
        startLine: 1,
        content: frontmatter,
      });
      expect(withFrontmatter.slice(1).map((chunk) => chunk.content)).toEqual([
        '# 主题\r\n正文 😀\r\n',
        '## 子题\r\nmore',
      ]);
      expect(withFrontmatter.slice(1).map((chunk) => chunk.headingPath)).toEqual([
        ['主题'],
        ['主题', '子题'],
      ]);

      const withoutFrontmatter = chunkMarkdown(source);
      expect(withoutFrontmatter[0].start).toBe(frontmatter.length);
      expect(withoutFrontmatter.map((chunk) => chunk.content)).toEqual([
        '# 主题\r\n正文 😀\r\n',
        '## 子题\r\nmore',
      ]);
      expectSourceRanges(source);
    }
  });

  it('does not treat fenced, indented or commented pseudo-headings as headings', () => {
    const cases = [
      '# Top\n\n````md\n```\n# fake\n```\n````\n\n## Real\nbody',
      '# Top\n\n<!--\n# fake\n-->\n\nbody',
      '# Top\n\n    # fake\n\nbody',
    ];
    for (const source of cases) {
      const chunks = chunkMarkdown(source);
      expect(chunks.every((chunk) => !chunk.headingPath.includes('fake'))).toBe(true);
      expect(chunks.every((chunk) => !chunk.content.startsWith('# fake'))).toBe(true);
    }

    const longFence = chunkMarkdown(cases[0]!);
    expect(longFence.map((chunk) => chunk.headingPath)).toEqual([['Top'], ['Top', 'Real']]);
    expect(longFence[0]!.content).toContain('````md\n```\n# fake\n```\n````');
  });

  it('tracks Setext, duplicate and skipped heading levels', () => {
    const chunks = chunkMarkdown('# Same\na\n\n### Jump\nb\n\n## Same\nc\n\n# Same\nd');
    expect(chunks.map((chunk) => chunk.headingPath)).toEqual([
      ['Same'],
      ['Same', 'Jump'],
      ['Same', 'Same'],
      ['Same'],
    ]);

    const setext = chunkMarkdown('Title\n=====\nbody\n\nSub\n---\nmore');
    expect(setext.map((chunk) => chunk.content)).toEqual([
      'Title\n=====\nbody\n',
      'Sub\n---\nmore',
    ]);
    expect(setext.map((chunk) => chunk.headingPath)).toEqual([['Title'], ['Title', 'Sub']]);
  });

  it('returns no chunks for empty or whitespace-only documents', () => {
    expect(chunkMarkdown('')).toEqual([]);
    expect(chunkMarkdown('\uFEFF')).toEqual([]);
    expect(chunkMarkdown('\n\n')).toEqual([]);
  });

  it('slices edits to exactly one chunk without touching its neighbours', () => {
    const source = '# A\none\n\n## B\ntwo\n\n## C\nthree';
    const chunks = chunkMarkdown(source);
    const target = chunks[1]!;
    expect(target.content).toBe('## B\ntwo\n');
    const edited = source.slice(0, target.start) + '## B\nchanged\n' + source.slice(target.end);
    const reparsed = chunkMarkdown(edited);
    expect(reparsed.map((chunk) => chunk.content)).toEqual([
      '# A\none\n',
      '## B\nchanged\n',
      '## C\nthree',
    ]);
    expect(edited.slice(0, chunks[0]!.end)).toBe(source.slice(0, chunks[0]!.end));
    expect(edited.slice(target.start)).toBe('## B\nchanged\n' + source.slice(target.end));
  });
});
