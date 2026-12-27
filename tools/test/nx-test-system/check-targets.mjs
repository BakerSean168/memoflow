import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import testTargets from './src/test-targets.js';

const { planTestTargets, usesVitest, areTargetsEqual } = testTargets;

const ROOT = process.cwd();
const rawArgs = process.argv.slice(2);
const shouldWrite = rawArgs.includes('--write');
const projectFilter = getArgValue('--project');
const mode = shouldWrite ? 'write' : 'check';

const projectFiles = await findProjectJsonFiles(ROOT);
const errors = [];
const changes = [];
let matchedProjectCount = 0;

for (const projectFile of projectFiles) {
  const raw = await readFile(projectFile, 'utf8');
  const json = JSON.parse(raw);
  if (!matchesProjectFilter(projectFile, json.name, projectFilter)) {
    continue;
  }

  matchedProjectCount += 1;
  const targets = json.targets ?? {};
  const projectRoot = toRelative(path.dirname(projectFile));
  const hasLocalVitestConfig = await fileExists(
    path.join(path.dirname(projectFile), 'vitest.config.ts'),
  );
  let changed = false;

  if (targets['test:performance']) {
    if (!targets['test:perf']) {
      targets['test:perf'] = targets['test:performance'];
      changed = true;
    }
    delete targets['test:performance'];
    changed = true;
  }

  const { plans, required, domain } = planTestTargets(
    json.name,
    projectRoot,
    targets,
    hasLocalVitestConfig,
  );
  for (const [targetName, targetPlan] of Object.entries(plans)) {
    if (areTargetsEqual(targets[targetName], targetPlan)) continue;
    if (shouldWrite) {
      targets[targetName] = targetPlan;
      changed = true;
    } else {
      errors.push(
        `${json.name}: target "${targetName}" drifted from the generator template in ${toRelative(projectFile)}`,
      );
    }
  }

  for (const deprecatedTarget of [
    'test:performance',
    'test:coverage:use-cases',
    'test:coverage:prisma-mappers',
  ]) {
    if (targets[deprecatedTarget]) {
      errors.push(
        `${json.name}: deprecated target "${deprecatedTarget}" must be folded into the standard vocabulary in ${toRelative(projectFile)}`,
      );
    }
  }

  for (const targetName of required) {
    if (!targets[targetName]) {
      errors.push(
        `${json.name}: missing required target "${targetName}" in ${toRelative(projectFile)}`,
      );
    }
  }

  if (targets.test && usesVitest(targets.test) && !targets['test:watch']) {
    errors.push(
      `${json.name}: vitest test target requires "test:watch" in ${toRelative(projectFile)}`,
    );
  }

  if (domain) {
    await checkDomainStructure(json.name, path.dirname(projectFile), errors);
  }

  if (changed) {
    json.targets = targets;
    changes.push(toRelative(projectFile));
    if (shouldWrite) {
      await writeFile(projectFile, `${JSON.stringify(json, null, 2)}\n`, 'utf8');
    }
  }
}

if (projectFilter && matchedProjectCount === 0) {
  console.error(
    `[test-target-governance] ${mode} failed: no project matched filter "${projectFilter}".`,
  );
  process.exit(1);
}

if (shouldWrite) {
  if (changes.length > 0) {
    console.log(`[test-target-governance] Updated ${changes.length} project.json files:`);
    for (const file of changes) {
      console.log(`  - ${file}`);
    }
  } else {
    console.log('[test-target-governance] No updates were needed.');
  }
}

if (errors.length > 0) {
  console.error(`[test-target-governance] ${mode} failed with ${errors.length} issue(s):`);
  for (const error of errors) {
    console.error(`  - ${error}`);
  }
  process.exit(1);
}

console.log(`[test-target-governance] ${mode} passed.`);

function getArgValue(flag) {
  const index = rawArgs.indexOf(flag);
  if (index === -1) {
    return null;
  }

  return rawArgs[index + 1] ?? null;
}

function matchesProjectFilter(projectFile, projectName, filter) {
  if (!filter) {
    return true;
  }

  const normalizedFilter = filter.replaceAll('\\', '/');
  const relativePath = toRelative(projectFile);
  return projectName === normalizedFilter || relativePath === normalizedFilter;
}

async function checkDomainStructure(projectName, projectDir, errors) {
  const structuralRules = [
    {
      implementationDirectories: ['src/server/domain/aggregates'],
      testDirectories: ['src/server/domain/aggregates'],
      label: 'aggregate',
    },
    {
      implementationDirectories: ['src/server/domain/entities'],
      testDirectories: ['src/server/domain/entities', 'src/server/domain/aggregates'],
      label: 'entity',
    },
    {
      implementationDirectories: ['src/server/domain/services'],
      testDirectories: ['src/server/domain/services'],
      label: 'domain service',
    },
    {
      implementationDirectories: ['src/server/domain/value-objects'],
      testDirectories: ['src/server/domain/value-objects'],
      label: 'value object',
    },
  ];

  for (const rule of structuralRules) {
    const hasImplementations = await Promise.all(
      rule.implementationDirectories.map((directory) =>
        hasImplementationFiles(path.join(projectDir, directory)),
      ),
    );

    if (!hasImplementations.some(Boolean)) {
      continue;
    }

    const hasTests = await Promise.all(
      rule.testDirectories.map((directory) => hasTestFiles(path.join(projectDir, directory))),
    );

    if (hasTests.some(Boolean)) {
      continue;
    }

    errors.push(
      `${projectName}: ${rule.implementationDirectories.join(' or ')} contains implementation files but no ${rule.label} tests under the governed subtree`,
    );
  }
}

async function hasImplementationFiles(dir) {
  if (!(await fileExists(dir))) {
    return false;
  }

  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue;
      if (await hasImplementationFiles(fullPath)) {
        return true;
      }
      continue;
    }

    if (await isImplementationFile(fullPath, entry.name)) {
      return true;
    }
  }

  return false;
}

async function hasTestFiles(dir) {
  if (!(await fileExists(dir))) {
    return false;
  }

  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (await hasTestFiles(fullPath)) {
        return true;
      }
      continue;
    }

    if (isTestFile(entry.name)) {
      return true;
    }
  }

  return false;
}

async function isImplementationFile(fullPath, fileName) {
  if (isTestFile(fileName)) {
    return false;
  }

  if (!/\.[cm]?[jt]sx?$/.test(fileName)) {
    return false;
  }

  if (fileName === 'index.ts' || fileName.endsWith('.d.ts')) {
    return false;
  }

  const source = await readFile(fullPath, 'utf8');
  const normalized = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

  return /\b(class|function|enum|createIdType|new ValueObject|extends ValueObject|extends AggregateRoot|extends Entity)\b/.test(
    normalized,
  );
}

function isTestFile(fileName) {
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(fileName);
}

async function fileExists(targetPath) {
  try {
    const stats = await readdir(path.dirname(targetPath));
    return stats.includes(path.basename(targetPath));
  } catch {
    return false;
  }
}

async function findProjectJsonFiles(root) {
  const found = [];
  await walk(root, found);
  return found;
}

async function walk(dir, found) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'coverage')
      continue;

    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(fullPath, found);
      continue;
    }

    if (entry.isFile() && entry.name === 'project.json') {
      found.push(fullPath);
    }
  }
}

function toRelative(filePath) {
  return path.relative(ROOT, filePath).replaceAll('\\', '/');
}
