'use strict';

const {
  formatFiles,
  getProjects,
  joinPathFragments,
  updateProjectConfiguration,
} = require('@nx/devkit');

const {
  planTestTargets,
  deriveWatchTarget,
  usesVitest,
  areTargetsEqual,
} = require('../../test-targets.js');

async function syncTestTargetsGenerator(tree, schema = {}) {
  const changedProjects = [];
  const matchedProjects = [];
  const missingTargets = [];
  const projects = getProjects(tree);

  for (const [projectName, projectConfig] of projects.entries()) {
    if (!matchesProjectFilter(projectName, projectConfig.root, schema.project)) {
      continue;
    }

    matchedProjects.push(projectName);
    const targets = { ...(projectConfig.targets ?? {}) };
    const projectRoot = projectConfig.root;
    const hasLocalVitestConfig = tree.exists(joinPathFragments(projectRoot, 'vitest.config.ts'));
    let changed = false;

    if (targets['test:performance']) {
      if (!targets['test:perf']) {
        targets['test:perf'] = targets['test:performance'];
      }
      delete targets['test:performance'];
      changed = true;
    }

    if (!targets['test:watch']) {
      const watchTarget = deriveWatchTarget(targets.test);
      if (watchTarget) {
        targets['test:watch'] = watchTarget;
        changed = true;
      }
    }

    const { plans, required } = planTestTargets(
      projectName,
      projectRoot,
      targets,
      hasLocalVitestConfig,
    );
    for (const [targetName, targetPlan] of Object.entries(plans)) {
      if (!areTargetsEqual(targets[targetName], targetPlan)) {
        targets[targetName] = targetPlan;
        changed = true;
      }
    }
    for (const targetName of required) {
      if (!targets[targetName]) {
        missingTargets.push(
          `${projectName}: missing required target "${targetName}" in ${joinPathFragments(projectRoot, 'project.json')}`,
        );
      }
    }

    if (targets.test && usesVitest(targets.test) && !targets['test:watch']) {
      missingTargets.push(
        `${projectName}: vitest test target requires "test:watch" in ${joinPathFragments(projectRoot, 'project.json')}`,
      );
    }

    if (changed) {
      updateProjectConfiguration(tree, projectName, {
        ...projectConfig,
        targets,
      });
      changedProjects.push(projectName);
    }
  }

  if (schema.project && matchedProjects.length === 0) {
    throw new Error(`[sync-test-targets] no project matched filter "${schema.project}".`);
  }

  if (missingTargets.length > 0) {
    throw new Error(
      `[sync-test-targets] unresolved target issues:\n${missingTargets.map((issue) => `- ${issue}`).join('\n')}`,
    );
  }

  if (changedProjects.length > 0) {
    await formatFiles(tree);
  }
}

function matchesProjectFilter(projectName, projectRoot, filter) {
  if (!filter) {
    return true;
  }

  const normalizedFilter = filter.replaceAll('\\', '/');
  return (
    projectName === normalizedFilter ||
    joinPathFragments(projectRoot, 'project.json') === normalizedFilter
  );
}

module.exports = syncTestTargetsGenerator;
module.exports.default = syncTestTargetsGenerator;
