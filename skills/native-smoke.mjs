import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Run with the prepared T3 Node and dependencies, outside the desktop Vitest graph.
const server = join(import.meta.dirname, '../vendor/t3code/apps/server');
const resolve = createRequire(join(server, 'package.json')).resolve;
const load = (specifier) => import(pathToFileURL(resolve(specifier)).href);
const Effect = await load('effect/Effect');
const NodeServices = await load('@effect/platform-node/NodeServices');
const HostProcess = await load('../../packages/shared/src/HostProcess.ts');
const { discoverClaudeSkills } = await load('./src/provider/Drivers/ClaudeSkills.ts');
const { planClaudeSkillDispatch } = await load('./src/provider/Drivers/ClaudeSkillDispatch.ts');
const root = mkdtempSync(join(tmpdir(), 'memoflow-skills-'));
try {
  const homePath = join(root, 'profile');
  const project = join(root, 'project');
  const bundle = join(root, 'bundle');
  mkdirSync(project);
  mkdirSync(homePath);
  cpSync(import.meta.dirname, bundle, { recursive: true });
  const discover = () =>
    Effect.runPromise(
      discoverClaudeSkills({ homePath }, project, {}).pipe(
        Effect.provideService(HostProcess.Platform, 'win32'), // Same managed-policy isolation as upstream.
        Effect.provide(NodeServices.layer),
      ),
    );
  const manage = (action, name) =>
    execFileSync(process.execPath, [join(bundle, 'manage.mjs'), action, project, name], {
      stdio: 'pipe',
    });
  assert.deepEqual(await discover(), []);
  for (const name of ['memoflow-note-research', 'memoflow-goal-review']) {
    const source = join(bundle, name, 'SKILL.md');
    const current = readFileSync(source, 'utf8');
    // Build the previous-release fixture from the metadata.version field, not a fixed release string.
    const previous = current
      .replace(/^description: .*$/m, 'description: Previous')
      .replace(/(\n  version: ['"])[^'"]+(['"])/, '$10.9.0$2');
    assert.notEqual(previous, current);
    assert.notEqual(previous, current.replace(/^description: .*$/m, 'description: Previous'));
    writeFileSync(source, previous);
    manage('install', name);
    assert.equal((await discover())[0].description, 'Previous');
    assert.throws(() => manage('install', name));
    writeFileSync(source, current);
    manage('update', name);
    const [skill] = await discover();
    assert.equal(skill.name, name);
    assert.equal(skill.scope, 'project');
    assert.ok(
      skill.enabled &&
        skill.userInvocable !== false &&
        skill.description &&
        skill.description !== 'Previous',
    );
    assert.equal(readFileSync(skill.path, 'utf8'), current);
    const prompt = '$' + name + ' example';
    assert.equal(
      planClaudeSkillDispatch(prompt, new Map([[skill.name, skill]]))?.commandText,
      '/' + name + ' example',
    );
    writeFileSync(skill.path, 'local edit');
    for (const action of ['update', 'disable']) assert.throws(() => manage(action, name));
    assert.equal(readFileSync(skill.path, 'utf8'), 'local edit');
    writeFileSync(skill.path, current);
    manage('disable', name);
    const remaining = await discover();
    assert.deepEqual(remaining, []);
    assert.equal(
      planClaudeSkillDispatch(prompt, new Map(remaining.map((s) => [s.name, s]))),
      undefined,
    );
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
