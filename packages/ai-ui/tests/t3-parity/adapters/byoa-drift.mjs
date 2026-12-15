import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const baseline = JSON.parse(
  readFileSync(resolve(import.meta.dirname, '../byoa-sources.json'), 'utf8'),
);

// Compare committed Git objects rather than worktree bytes (CRLF, filters, local edits).
export function compareSources(tree, sources = baseline.sources) {
  const files = new Map();
  for (const line of tree.split('\0').filter(Boolean)) {
    const [header, path] = line.split('\t');
    const [mode, type, sha] = header.split(' ');
    if (!path || !sha) throw new Error('Invalid git ls-tree output');
    files.set(path, { mode, type, sha });
  }
  return sources.flatMap((source) => {
    const item = files.get(source.path);
    const reason = !item
      ? 'missing'
      : item.type !== 'blob' || item.mode !== '100644'
        ? 'type-or-mode'
        : item.sha !== source.blob
          ? 'changed'
          : null;
    return reason ? [{ ...source, reason, actual: item?.sha ?? null }] : [];
  });
}

export function inspectCheckout(directory, ref) {
  if (!directory || !ref || !/^([a-zA-Z0-9_][a-zA-Z0-9_./-]*)$/.test(ref) || ref.includes('..'))
    throw new Error('Expected an existing checkout and explicit commit, tag or branch');
  const cwd = realpathSync(directory);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)),
  );
  const git = (...args) =>
    execFileSync('git', ['--no-pager', '--no-replace-objects', '-C', cwd, ...args], {
      encoding: 'utf8',
      env: {
        ...env,
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: '',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_TERMINAL_PROMPT: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  if (realpathSync(git('rev-parse', '--show-toplevel').trim()) !== cwd)
    throw new Error('Specify the checkout root');
  const target = git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim();
  const tree = git('ls-tree', '-z', target, '--', ...baseline.sources.map((s) => s.path));
  return {
    upstreamSha: baseline.upstreamSha,
    target,
    checked: baseline.sources.length,
    drift: compareSources(tree),
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv.length !== 4)
      throw new Error('Usage: node byoa-drift.mjs <checkout-root> <ref>');
    const report = inspectCheckout(process.argv[2], process.argv[3]);
    console.log(JSON.stringify(report, null, 2));
    if (report.drift.length) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
