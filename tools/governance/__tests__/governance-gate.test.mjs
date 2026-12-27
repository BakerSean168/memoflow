import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const rootProject = JSON.parse(readFileSync(path.join(ROOT, 'project.json'), 'utf8'));
const gate = rootProject.targets['governance-check'].options;
const gateScripts = gate.commands.map(
  (command) => command.match(/^node \.\/([\w./-]+\.mjs)(?: --check)?$/u)?.[1],
);
const TOOL_TEST_OWNERS = [
  'test:governance',
  'governance-tools:test',
  'test-system-v2:test',
  'test-system-v2:test:governance',
  'test-system-v2:ruleset',
];

describe('root governance gate', () => {
  it('runs each audit once, in order', () => {
    expect(gate.parallel).toBe(false);
    expect(gateScripts).not.toContain(undefined);
    expect(gateScripts.length).toBeGreaterThan(0);
    expect(gateScripts.filter((script, index) => gateScripts.indexOf(script) !== index)).toEqual(
      [],
    );
  });

  it('only references scripts that still exist in the repository', () => {
    for (const script of gateScripts) {
      expect(existsSync(path.join(ROOT, script)), script).toBe(true);
    }
  });

  it('keeps the removed engineering rule framework out of the gate', () => {
    expect(gate.commands.join(' ')).not.toMatch(/engineering-rule|engineering-rules\.json/gu);
    expect(gateScripts).not.toContain('tools/governance/engineering-rule-adapter.mjs');
    expect(gateScripts).not.toContain('tools/governance/engineering-input-dependency-audit.mjs');
  });

  it('separates the audit gate from the tool self-tests', () => {
    expect(rootProject.targets['governance-check'].dependsOn).toBeUndefined();
    expect(rootProject.targets['governance-test'].dependsOn).toEqual(TOOL_TEST_OWNERS);
  });
});
