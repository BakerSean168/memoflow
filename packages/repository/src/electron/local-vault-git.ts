import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type { LocalVaultGitChange, LocalVaultGitChanges } from '@memoflow/repository-contracts';
import {
  DEFAULT_EXCLUDED_DIRECTORY_NAMES,
  isExcludedDirectoryName,
  isKnowledgeNoteFileName,
  isRelativePathIncluded,
} from './knowledge-note-collection-policy';

const runFile = promisify(execFile);

/**
 * Porcelain -z uses repository-relative paths; rename records put the destination first.
 *
 * The projection applies the same included-folder rule as the note
 * collection, judging a move's source and destination separately: moving
 * into scope reads as added, moving out of scope reads as deleted at the
 * old path, and changes wholly outside scope never surface. Badge and
 * workspace list consume this one projection, so they cannot diverge.
 */
export function parseVaultGitStatus(
  output: string,
  repositoryRoot: string,
  vaultRoot: string,
  includedFolders: readonly string[],
): LocalVaultGitChange[] {
  const records = output.split('\0');
  const changes = new Map<string, LocalVaultGitChange>();
  const localPath = (gitPath: string): string | null => {
    const relative = path.relative(vaultRoot, path.resolve(repositoryRoot, gitPath));
    if (
      !relative ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      return null;
    if (
      !isKnowledgeNoteFileName(relative) ||
      relative
        .split(path.sep)
        .some((part) => isExcludedDirectoryName(part, DEFAULT_EXCLUDED_DIRECTORY_NAMES))
    )
      return null;
    return relative.split(path.sep).join('/');
  };
  for (let index = 0; index < records.length; index++) {
    const record = records[index]!;
    if (record.length < 4) continue;
    const xy = record.slice(0, 2);
    const destination = localPath(record.slice(3));
    const moved = /[RC]/.test(xy);
    const previous = moved ? localPath(records[++index] ?? '') : null;
    const destinationInScope =
      destination !== null && isRelativePathIncluded(destination, includedFolders);
    const previousInScope = previous !== null && isRelativePathIncluded(previous, includedFolders);
    if (!destinationInScope) {
      // Renamed out of the Vault or out of the included folders: the note
      // left the collection, which the workspace reports as a deletion.
      if (previousInScope && xy.includes('R'))
        changes.set(previous!, { relativePath: previous!, status: 'deleted' });
      continue;
    }
    const status: LocalVaultGitChange['status'] =
      xy.includes('U') || xy === 'AA' || xy === 'DD'
        ? 'conflicted'
        : xy.includes('D')
          ? 'deleted'
          : xy === '??' || xy.includes('A') || xy.includes('C')
            ? 'added'
            : xy.includes('R')
              ? previousInScope
                ? 'renamed'
                : 'added'
              : 'modified';
    changes.set(destination!, {
      relativePath: destination!,
      status,
      ...(status === 'renamed' && previous ? { previousPath: previous } : {}),
    });
  }
  return [...changes.values()].sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

export async function readVaultGitChanges(
  vaultRoot: string,
  includedFolders: readonly string[],
): Promise<Pick<LocalVaultGitChanges, 'state' | 'changes'>> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'])
    delete env[key];
  const git = (...args: string[]) =>
    runFile(
      'git',
      ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-C', vaultRoot, ...args],
      { env, timeout: 10_000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8', windowsHide: true },
    );
  try {
    const root = await git('rev-parse', '--show-toplevel');
    const status = await git(
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--ignore-submodules=all',
      '--',
      '.',
    );
    return {
      state: 'ready',
      changes: parseVaultGitStatus(status.stdout, root.stdout.trim(), vaultRoot, includedFolders),
    };
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? '';
    return {
      state: /not a git repository/i.test(stderr) ? 'not-repository' : 'unavailable',
      changes: [],
    };
  }
}
