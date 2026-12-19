import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

function productionFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = resolve(directory, entry.name);
    if (entry.isDirectory()) return productionFiles(file);
    if (!entry.name.endsWith('.ts') || /\.(?:test|spec)\.ts$/.test(entry.name)) return [];
    return [file];
  });
}

describe('AI client independent runtime boundary', () => {
  it('limits desktop IPC adapters to business queries', async () => {
    const client = await import('./index');
    expect(typeof client.createAIHttpClient).toBe('function');
    expect(client).not.toHaveProperty('createAIIpcClient');
    expect(
      Object.keys(
        client.createAIIpcAdapters({} as import('@memoflow/ipc-client').IResultIpcClient),
      ).sort(),
    ).toEqual(['analytics', 'evaluationReport', 'knowledge']);
  });

  it('forbids importing AI server implementation from any client source', () => {
    const invalid = productionFiles(import.meta.dirname).flatMap((file) => {
      const content = readFileSync(file, 'utf8');
      const imports = Array.from(
        content.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g),
        (match) => match[1],
      );
      return imports
        .filter(
          (value) =>
            value === '@memoflow/ai' ||
            value.startsWith('@memoflow/ai/') ||
            /(?:^|\/)server(?:\/|$)/.test(value),
        )
        .map((value) => `${file}: ${value}`);
    });
    expect(invalid).toEqual([]);

    const manifest = JSON.parse(
      readFileSync(resolve(import.meta.dirname, '../package.json'), 'utf8'),
    );
    expect(Object.keys(manifest.dependencies ?? {})).not.toContain('@memoflow/ai');
  });
});
