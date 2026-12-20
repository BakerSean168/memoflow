import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { resolveT3ProfileDir } from './t3-profile';

vi.mock('electron', () => ({ app: { isPackaged: false } }));

describe('T3 development storage', () => {
  const repo = path.resolve('checkout');
  const profile = path.join(repo, '.desktop-dev/data/profiles/p_A');
  it('keeps scratch outside the checkout and separates accounts and worktrees', () => {
    const dir = resolveT3ProfileDir(profile, repo);
    expect(path.relative(repo, dir).split(path.sep)[0]).toBe('..');
    expect(resolveT3ProfileDir(path.join(profile, '../p_B'), repo)).not.toBe(dir);
    const other = path.resolve('other');
    expect(resolveT3ProfileDir(path.join(other, '.desktop-dev/data/profiles/p_A'), other)).not.toBe(
      dir,
    );
  });
  it('keeps isolated test and external profiles in their own directories', () => {
    const isolated = path.resolve('temporary/data/profiles/p_A');
    expect(resolveT3ProfileDir(isolated, repo)).toBe(isolated);
  });
});
