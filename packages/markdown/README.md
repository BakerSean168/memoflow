# `@memoflow/markdown`

Source-preserving Markdown chunking shared by context indexing and memory preview.

## Contract

- Parse with `mdast-util-from-markdown` plus YAML frontmatter extensions.
- Return exact `source.slice(start, end)` values; never reserialize Markdown.
- Offsets are UTF-16 code units with an inclusive `start` and exclusive `end`.
- `startLine` / `endLine` are 1-based and inclusive.
- `headingPath` follows real top-level ATX and Setext headings only.
- Context indexing uses `includeFrontmatter: false`; memory previews use `true`.
- TXT paragraph splitting stays with the memory provider.

```ts
import { chunkMarkdown } from '@memoflow/markdown';

const chunks = chunkMarkdown(markdown, { includeFrontmatter: true });
for (const chunk of chunks) {
  console.log(chunk.type, chunk.startLine, chunk.endLine, chunk.headingPath, chunk.content);
}
```

`type` is `frontmatter` for the leading metadata fragment and `section` for body
content grouped under the active heading. Frontmatter is one independent chunk;
body chunks follow the same boundaries for both consumers.
