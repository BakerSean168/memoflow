#!/usr/bin/env node
/**
 * Package Export Audit
 *
 * Ensures feature package public surfaces stay within documented whitelist.
 */

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..', '..');
const PACKAGES = path.join(ROOT, 'packages');
const infraForbiddenNameRegex = /(Prisma|PowerSync|Adapter|Repository)$/;

/**
 * Documented root-export exceptions. AI-VNEXT-07 removed every concrete
 * Python/AIService runtime adapter from the root barrel. The evaluation report
 * file adapter remains host-composed because API/Desktop own the report root.
 */
const DOCUMENTED_ROOT_CONCRETE_EXPORTS = {
  ai: new Set(['AIEvaluationReportFileAdapter']),
};

const APPLICATION_BARREL_SPECIFIERS = ['./application-server', './server/application'];
const INFRA_BARREL_SPECIFIERS = ['./infrastructure-server', './server/infrastructure'];
const API_BARREL_FORBIDDEN_SERVER_SPECIFIER_REGEX =
  /export\s+(?:type\s+)?(?:\{[^}]*\}|\*)\s+from\s+['"]\.\.\/server\/(?:domain|application|transport|infrastructure)(?:\/[^'"]*)?['"]/gm;

const DEFAULT_ALLOWED_SUBPATHS = ['.', './api', './client', './electron'];

const STRICT_ALLOWED_SUBPATHS = {};

const PACKAGE_SPECIFIC_SUBPATHS = {
  // ./mobile: browser-safe Goal runtime seam for the Capacitor WebView (#1689 M2).
  goal: ['./analytics', './events', './schedule-execution', './schedule-projection', './mobile'],
  relation: ['./mobile'],
  // ./mobile: browser-safe Label runtime seam for the Capacitor WebView (#1689 F1-a).
  label: ['./mobile'],
  'shared-primitives': ['./*'],
  'transport-contracts': ['./*'],
  'desktop-contracts': ['./*'],
  'reliable-messaging-contracts': ['./*'],
  'operations-contracts': ['./*'],
  'label-contracts': ['./*'],
  'data-portability-contracts': ['./*'],
  'goal-contracts': ['./*'],
  'ai-contracts': ['./*'],
  'ai-client': ['./*'],
  'goal-ui': ['./composables/useGoal', './host', './style.css'], // style.css: Vite library CSS consumed by the packaged Desktop renderer (see #894).
  'notification-client': [],
  'routine-client': [],
  'account-client': [],
  'routine-contracts': ['./method-library'],
  'notification-ui': ['./host', './style.css'], // style.css: Vite library CSS consumed by the packaged Desktop renderer (see #894).
  'account-ui': ['./host'],
  'setting-ui': ['./host', './sections'],
  'routine-ui': [
    './host',
    './components/RoutineCapsulePreview',
    './components/RoutineUpcomingWidget',
    './views/RoutineConfigurationView',
    './composables/routineUpcomingCache',
  ],
  'notification-contracts': ['./*'],
  'account-contracts': ['./*'],
  account: ['./api', './electron'],
  'task-contracts': ['./*'],
  'task-ui': ['./host', './composables/*', './components/*', './style.css'], // style.css: Vite library CSS consumed by the packaged Desktop renderer (see #894).
  'schedule-ui': ['./host', './style.css'], // style.css: Vite library CSS consumed by the packaged Desktop renderer (see #894).
  schedule: ['./mobile'],
  // Read-only local preference time query for the Capacitor host (#2007).
  setting: ['./mobile'],
  'schedule-contracts': ['./*'],
  'setting-contracts': ['./*'],
  'cloud-auth-contracts': ['./*'],
  'goal-workspace-contracts': ['./*'],
  'task-workspace-contracts': ['./*'],
  'relation-contracts': ['./*'],
  'repository-contracts': ['./*'],
  'repository-client': [],
  'repository-ui': ['./host', './style.css'], // style.css: Vite library CSS consumed by the packaged Desktop renderer (see #894).
  'host-runtime': ['./electron-ipc'],
  // ./mobile: browser-safe Task runtime seam for the Capacitor WebView (#1688 M1-B).
  task: [
    './analytics',
    './testing',
    './schema',
    './schedule-execution',
    './schedule-projection',
    './mobile',
  ],
  ai: ['./adapters', './agent-gateway', './ports', './schema', './testing'],
  repository: ['./schema', './server'],
  'cloud-auth': ['./server'],
  'agent-gateway': ['./server'],
  // ./mobile: browser-safe Notification runtime seam for the Capacitor WebView (#1689 M2).
  notification: ['./commands', './schedule-execution', './server', './mobile'],
  routine: [
    './schema',
    './mobile',
    './schedule-execution',
    './schedule-execution/routine',
    './schedule-projection',
    './schedule-projection/routine',
    './routine-runtime',
    './server',
  ],
  // Transaction composition has no singleton connection side effects; shared owner code
  // can import it in Desktop without initializing the API's PostgreSQL client.
  database: ['./prisma', './environment', './transaction'],
  patterns: ['./scheduler', './repository', './cache', './events', './operations', './lease'],
  utils: [
    './domain',
    './errors',
    './frontend',
    './lifecycle',
    './logger',
    './result',
    './shared',
    './validation',
    './winston',
  ],
  'test-utils': [
    './helpers',
    './helpers/*',
    './mocks',
    './fixtures',
    './fixtures/*',
    './setup',
    './setup/*',
  ],
  // ./brand, ./manifest: static asset entrypoints split from the root barrel (#1967).
  assets: ['./images', './audio', './brand', './manifest'],
  'ui-core': ['./styles/globals.css', './styles/theme.css'],
  'ui-host-contracts': ['.'],
  'ui-vue-shadcn': [
    './components/ui/button',
    './components/ui/card',
    './components/ui/input',
    './components/ui/label',
    './components/ui/sonner',
    './components/ui/tabs',
    './components/ui/tooltip',
    './composables/useProgressBar',
    './globals.css',
  ],
  'app-vue': [
    './style.css', // Vite library CSS consumed by the packaged Desktop renderer.
    './web-overlays',
    './di',
    './di/keys',
    './di/schedule-ui-host',
    './desktop',
    './shared/utils/desktop-profile-access',
    './shared/utils/product-time',
    './plugins/i18n',
    './router',
    './web-core',
    './web-shell-core',
    './web-bootstrap',
    './web-i18n',
    './platform/server-state',
    './locales/production-messages',
    './layouts/shell/AppShell.vue',
    './layouts/shell/previews/ScheduleCapsulePreview.vue',
    './layouts/shell/useAppShellStore',
    './layouts/shell/usePanelWidth',
    './shared/components/GlobalConfirmDialog.vue',
    './components/shared/ListPageShell.vue',
    // Source-only entrypoints (#1894): the workspace export map is the single
    // source of truth for workspace package resolution, so the E2E and story
    // harnesses reach these through the package export condition.
    './di/task-ui-host',
    './layouts/shell/WindowHeader.vue',
    './layouts/shell/plugin-nav-capsules',
    './shared/components/ProductDateTimePicker.vue',
    './shared/components/ProductEditorFrame.vue',
    './shared/components/ProductSingleSelectFilter.vue',
    './shared/keyboard/runtime',
  ],
  // Source-only entrypoints (#1894): the server composition roots and the
  // shared contract fixtures are reached through the package export condition.
  account: ['./server'],
  schedule: ['./mobile', './server'],
  'plugin-contracts': ['./fixtures/plugin-packages'],
};

function subpathMatches(subpath, pattern) {
  if (pattern.endsWith('/*')) {
    return subpath === pattern.slice(0, -2) || subpath.startsWith(pattern.slice(0, -1));
  }
  return subpath === pattern;
}

function isSubpathAllowed(pkgName, subpath) {
  const strict = STRICT_ALLOWED_SUBPATHS[pkgName];
  if (strict) {
    return strict.some((pattern) => subpathMatches(subpath, pattern));
  }

  const defaultOk = DEFAULT_ALLOWED_SUBPATHS.some((pattern) => subpathMatches(subpath, pattern));
  if (defaultOk) return true;

  const specific = PACKAGE_SPECIFIC_SUBPATHS[pkgName] || [];
  return specific.some((pattern) => subpathMatches(subpath, pattern));
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function auditRootBarrel(pkg, violations) {
  const indexPath = path.join(PACKAGES, pkg, 'src', 'index.ts');
  if (!existsSync(indexPath)) return;
  const content = readFileSync(indexPath, 'utf8');
  const rel = path.relative(ROOT, indexPath).replaceAll('\\', '/');

  for (const specifier of APPLICATION_BARREL_SPECIFIERS) {
    const exportAll = new RegExp(
      `export\\s*\\*\\s*from\\s+['\"]${escapeRegExp(specifier)}['\"]`,
      'm',
    );
    if (exportAll.test(content)) {
      violations.push(`${rel} root barrel must not use "export * from '${specifier}'"`);
    }
  }

  for (const specifier of INFRA_BARREL_SPECIFIERS) {
    const exportAll = new RegExp(
      `export\\s*\\*\\s*from\\s+['\"]${escapeRegExp(specifier)}['\"]`,
      'm',
    );
    if (exportAll.test(content)) {
      violations.push(`${rel} root barrel must not use "export * from '${specifier}'"`);
    }

    const namedExportPattern = new RegExp(
      `export\\s*\\{([^}]+)\\}\\s*from\\s+['\"]${escapeRegExp(specifier)}['\"]`,
      'gm',
    );

    let match;
    while ((match = namedExportPattern.exec(content)) !== null) {
      const names = match[1].split(',').map((name) => name.trim());
      const documented = DOCUMENTED_ROOT_CONCRETE_EXPORTS[pkg] ?? new Set();
      for (const name of names) {
        if (infraForbiddenNameRegex.test(name) && !/^create/i.test(name) && !documented.has(name)) {
          violations.push(
            `${rel} re-exports infra concrete '${name}' from ${specifier} (forbidden)`,
          );
        }
      }
    }
  }
}

function auditApiBarrel(pkg, violations) {
  const indexPath = path.join(PACKAGES, pkg, 'src', 'api', 'index.ts');
  if (!existsSync(indexPath)) return;
  const content = readFileSync(indexPath, 'utf8');
  const rel = path.relative(ROOT, indexPath).replaceAll('\\', '/');

  let match;
  API_BARREL_FORBIDDEN_SERVER_SPECIFIER_REGEX.lastIndex = 0;
  while ((match = API_BARREL_FORBIDDEN_SERVER_SPECIFIER_REGEX.exec(content)) !== null) {
    violations.push(`${rel} api barrel must not re-export server internals (${match[0].trim()})`);
  }
}

function auditExportMap(pkg, violations) {
  const pkgJsonPath = path.join(PACKAGES, pkg, 'package.json');
  if (!existsSync(pkgJsonPath)) return;
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
  if (!pkgJson.exports) return;

  const rel = path.relative(ROOT, pkgJsonPath).replaceAll('\\', '/');
  for (const key of Object.keys(pkgJson.exports)) {
    if (!isSubpathAllowed(pkg, key)) {
      violations.push(
        `${rel} exports "${key}" which is not in the allowed whitelist for this package`,
      );
    }
  }
}

function main() {
  const pkgs = readdirSync(PACKAGES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  const violations = [];

  for (const pkg of pkgs) {
    auditRootBarrel(pkg, violations);
    auditApiBarrel(pkg, violations);
    auditExportMap(pkg, violations);
  }

  if (violations.length > 0) {
    console.error('❌ Package Export Audit FAILED');
    for (const violation of violations) {
      console.error(`  - ${violation}`);
    }
    process.exit(1);
  }

  console.log('✅ Package Export Audit passed');
}

main();
