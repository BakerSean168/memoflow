import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  findCrossDomainOwnershipViolations,
  validateCrossDomainOwnershipManifest,
} from '../lib/cross-domain-ownership.mjs';

const SHIPPED_MANIFEST = JSON.parse(
  readFileSync(
    path.join(import.meta.dirname, '..', 'cross-domain-ownership-manifest.json'),
    'utf8',
  ),
);

const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixtureRoot() {
  const root = path.join(tmpdir(), `memoflow-cross-domain-${crypto.randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  return root;
}

function baseManifest() {
  return {
    version: 1,
    owners: [
      {
        id: 'owner',
        packagePath: 'packages/owner',
        forbiddenProductionDependencies: ['@memoflow/other'],
        forbiddenProductionImports: ['@memoflow/other'],
        forbiddenConfigurationReferences: [
          { path: 'packages/owner/tsup.config.ts', values: ['@memoflow/other'] },
        ],
      },
    ],
    retiredVocabulary: [{ id: 'retired', token: 'RetiredType', roots: ['packages'] }],
    exceptions: [
      {
        id: 'composition',
        owner: 'host',
        reason: 'Host composition',
        retireBy: 'permanent',
        architectureJustification: 'Explicit host boundary',
      },
    ],
  };
}

describe('cross-domain ownership governance', () => {
  it('detects production dependency, import, config and retired vocabulary residue while ignoring tests/dev dependencies', () => {
    const root = fixtureRoot();
    mkdirSync(path.join(root, 'packages/owner/src/__tests__'), { recursive: true });
    writeFileSync(
      path.join(root, 'packages/owner/package.json'),
      JSON.stringify({
        dependencies: { '@memoflow/other': 'workspace:*' },
        devDependencies: { '@memoflow/other': 'workspace:*' },
      }),
    );
    writeFileSync(
      path.join(root, 'packages/owner/tsup.config.ts'),
      "external: ['@memoflow/other']",
    );
    writeFileSync(
      path.join(root, 'packages/owner/src/index.ts'),
      "import type { Other } from '@memoflow/other'; export const value: Other | null = null; export type RetiredType = string;",
    );
    writeFileSync(
      path.join(root, 'packages/owner/src/__tests__/owner.spec.ts'),
      "import '@memoflow/other'; const value: RetiredType | null = null;",
    );

    const violations = findCrossDomainOwnershipViolations(root, baseManifest());
    expect(violations.map((violation) => violation.kind)).toEqual([
      'forbidden-configuration-reference',
      'production-dependency',
      'production-import',
      'retired-vocabulary',
    ]);
    expect(
      violations.every((violation) => violation.relativePath.includes('src/__tests__') === false),
    ).toBe(true);
  });

  it('requires ownership metadata and permanent architecture justification for exceptions', () => {
    const errors = validateCrossDomainOwnershipManifest({
      version: 1,
      owners: [],
      retiredVocabulary: [],
      exceptions: [{ id: 'missing', owner: 'x', reason: 'y', retireBy: 'permanent' }],
    });

    expect(errors).toContain('manifest.owners must be a non-empty array');
    expect(errors).toContain(
      'exceptions[0].architectureJustification is required for permanent exceptions',
    );
  });

  it('locks setting-ui against cross-domain mirror ports and proves the lock fires', () => {
    // The shipped lock: a Settings section contributed by another domain arrives
    // through the Settings Section registry, so setting-ui may not take a
    // hand-written mirror port on another domain's contracts (#1677 PR-6).
    const settingUiOwner = SHIPPED_MANIFEST.owners.find((owner) => owner.id === 'setting-ui');
    expect(settingUiOwner).toBeDefined();
    expect(settingUiOwner.packagePath).toBe('packages/setting-ui');
    expect(settingUiOwner.forbiddenProductionDependencies).toContain(
      '@memoflow/repository-contracts',
    );
    expect(settingUiOwner.forbiddenProductionImports).toContain('@memoflow/repository-ui');
    expect(settingUiOwner.forbiddenProductionDependencies).toContain(
      '@memoflow/notification-contracts',
    );
    expect(settingUiOwner.forbiddenProductionDependencies).toContain('@memoflow/notification-ui');
    expect(settingUiOwner.forbiddenProductionImports).toContain('@memoflow/notification-contracts');
    expect(settingUiOwner.forbiddenProductionImports).toContain('@memoflow/notification-ui');
    expect(settingUiOwner.forbiddenProductionDependencies).toContain('@memoflow/account-contracts');
    expect(settingUiOwner.forbiddenProductionDependencies).toContain('@memoflow/account-client');
    expect(settingUiOwner.forbiddenProductionDependencies).toContain('@memoflow/account-ui');
    expect(settingUiOwner.forbiddenProductionImports).toContain('@memoflow/account-contracts');
    expect(settingUiOwner.forbiddenProductionImports).toContain('@memoflow/account-ui');
    expect(validateCrossDomainOwnershipManifest(SHIPPED_MANIFEST)).toEqual([]);

    // Counter-example: re-introducing the mirror port must turn the audit red.
    const root = fixtureRoot();
    mkdirSync(path.join(root, 'packages/setting-ui/src'), { recursive: true });
    writeFileSync(
      path.join(root, 'packages/setting-ui/package.json'),
      JSON.stringify({
        dependencies: { '@memoflow/repository-contracts': 'workspace:*' },
      }),
    );
    writeFileSync(
      path.join(root, 'packages/setting-ui/src/setting-ui-host.ts'),
      "import type { ListKnowledgeRepositoryConnectionsRes } from '@memoflow/repository-contracts';",
    );

    const violations = findCrossDomainOwnershipViolations(root, SHIPPED_MANIFEST);
    expect(
      violations
        .filter((violation) => violation.owner === 'setting-ui')
        .map((violation) => violation.kind)
        .sort(),
    ).toEqual(['production-dependency', 'production-import']);

    // Counter-example: re-introducing the migrated Notification mirror port
    // (contracts or owner UI) must also turn the audit red.
    const notificationRoot = fixtureRoot();
    mkdirSync(path.join(notificationRoot, 'packages/setting-ui/src'), { recursive: true });
    writeFileSync(
      path.join(notificationRoot, 'packages/setting-ui/package.json'),
      JSON.stringify({
        dependencies: {
          '@memoflow/notification-contracts': 'workspace:*',
          '@memoflow/notification-ui': 'workspace:*',
        },
      }),
    );
    writeFileSync(
      path.join(notificationRoot, 'packages/setting-ui/src/setting-ui-host.ts'),
      "import type { NotificationPreferenceClientDTO } from '@memoflow/notification-contracts';\nimport { NotificationSettings } from '@memoflow/notification-ui';",
    );

    const notificationViolations = findCrossDomainOwnershipViolations(
      notificationRoot,
      SHIPPED_MANIFEST,
    );
    expect(
      notificationViolations
        .filter((violation) => violation.owner === 'setting-ui')
        .map((violation) => `${violation.kind}:${violation.value}`)
        .sort(),
    ).toEqual([
      'production-dependency:@memoflow/notification-contracts',
      'production-dependency:@memoflow/notification-ui',
      'production-import:@memoflow/notification-contracts',
      'production-import:@memoflow/notification-ui',
    ]);

    // Counter-example: re-introducing the migrated Account mirror port (contracts
    // or owner UI) must also turn the audit red.
    const accountRoot = fixtureRoot();
    mkdirSync(path.join(accountRoot, 'packages/setting-ui/src'), { recursive: true });
    writeFileSync(
      path.join(accountRoot, 'packages/setting-ui/package.json'),
      JSON.stringify({
        dependencies: {
          '@memoflow/account-contracts': 'workspace:*',
          '@memoflow/account-ui': 'workspace:*',
        },
      }),
    );
    writeFileSync(
      path.join(accountRoot, 'packages/setting-ui/src/setting-ui-host.ts'),
      "import type { AccountClientPort } from '@memoflow/account-contracts';\nimport { AccountSettingsSection } from '@memoflow/account-ui';",
    );

    const accountViolations = findCrossDomainOwnershipViolations(accountRoot, SHIPPED_MANIFEST);
    expect(
      accountViolations
        .filter((violation) => violation.owner === 'setting-ui')
        .map((violation) => `${violation.kind}:${violation.value}`)
        .sort(),
    ).toEqual([
      'production-dependency:@memoflow/account-contracts',
      'production-dependency:@memoflow/account-ui',
      'production-import:@memoflow/account-contracts',
      'production-import:@memoflow/account-ui',
    ]);
  });
});
