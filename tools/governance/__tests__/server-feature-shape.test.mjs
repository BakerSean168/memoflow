import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { auditPackageShape } from '../server-feature-shape-audit.mjs';

const roots = [];

function makeSourceRoot({ semanticCore = 'domain', omit = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'memoflow-server-shape-'));
  roots.push(root);
  const src = join(root, 'src');
  const rootDirs = ['server', 'api', 'client', 'electron'].filter((dir) => !omit.includes(dir));
  for (const dir of rootDirs) mkdirSync(join(src, dir), { recursive: true });

  if (!omit.includes('server')) {
    for (const dir of ['application', 'transport', 'infrastructure', semanticCore]) {
      if (!omit.includes(`server/${dir}`)) mkdirSync(join(src, 'server', dir), { recursive: true });
    }
    if (!omit.includes('server/index.ts'))
      writeFileSync(join(src, 'server', 'index.ts'), 'export {};\n');
  }
  return src;
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop(), { recursive: true, force: true });
});

describe('server feature shape semantic core', () => {
  it('keeps AI desktop-only while retaining the API requirement for other packages', () => {
    const src = makeSourceRoot({ omit: ['api'] });
    expect(auditPackageShape('ai', src)).toBeNull();
    expect(auditPackageShape('goal', src)).toEqual({ package: 'goal', missing: ['api'] });
    expect(auditPackageShape('ai', makeSourceRoot())).toEqual({
      package: 'ai',
      forbidden: ['api'],
    });
  });

  it('accepts Setting server/preferences without reviving an empty server/domain directory', () => {
    const src = makeSourceRoot({ semanticCore: 'preferences' });
    expect(auditPackageShape('setting', src)).toBeNull();
  });

  it('still requires server/domain for ordinary server-first packages', () => {
    const src = makeSourceRoot({ semanticCore: 'preferences' });
    expect(auditPackageShape('goal', src)).toEqual({
      package: 'goal',
      missing: ['server/domain'],
    });
  });

  it('does not weaken the shared application/transport/infrastructure requirements', () => {
    const src = makeSourceRoot({ semanticCore: 'preferences', omit: ['server/transport'] });
    expect(auditPackageShape('setting', src)).toEqual({
      package: 'setting',
      missing: ['server/transport'],
    });
  });

  it('accepts the AI package without an HTTP transport layer', () => {
    // T3 is Desktop-only: AI business transport lives in `src/electron`, so the
    // retired `server/transport` controllers must not be required back.
    const src = makeSourceRoot({ omit: ['api', 'server/transport'] });
    expect(auditPackageShape('ai', src)).toBeNull();
    const goalSrc = makeSourceRoot({ omit: ['server/transport'] });
    expect(auditPackageShape('goal', goalSrc)).toEqual({
      package: 'goal',
      missing: ['server/transport'],
    });
  });

  it('accepts an extracted standalone client package for the client root requirement', () => {
    // notification-client (#630) and task-client (#635) own the extracted client
    // surfaces, exactly like goal-client and schedule-client; packages without one
    // still need an in-package src/client directory.
    const src = makeSourceRoot({ omit: ['client'] });
    expect(auditPackageShape('notification', src)).toBeNull();
    expect(auditPackageShape('account', src)).toBeNull();
    expect(auditPackageShape('task', src)).toBeNull();
    expect(auditPackageShape('repository', src)).toBeNull();
    // Setting's semantic core is server/preferences, so its fixture needs it too;
    // setting-client (#630) now owns the extracted client surface.
    const settingSrc = makeSourceRoot({ semanticCore: 'preferences', omit: ['client'] });
    expect(auditPackageShape('setting', settingSrc)).toBeNull();
  });
});
