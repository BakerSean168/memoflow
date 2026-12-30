import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { matchesGlob } from 'node:path';
import test from 'node:test';
import YAML from 'yaml';
import lifecycle from '../lib/release-lifecycle.cjs';

const readRepoFile = (path) => readFile(new URL(`../../../${path}`, import.meta.url), 'utf8');

function workflowStep(workflow, name) {
  const marker = `- name: ${name}`;
  const start = workflow.indexOf(marker);
  assert.notEqual(start, -1, `workflow step not found: ${name}`);
  const next = workflow.indexOf('\n      - name:', start + marker.length);
  return workflow.slice(start, next < 0 ? workflow.length : next);
}

test('release-please prepares a Release PR only on manual verified-main dispatch and never publishes', async () => {
  const [workflow, config] = await Promise.all([
    readRepoFile('.github/workflows/release-please.yml'),
    readRepoFile('release-please-config.json'),
  ]);

  assert.match(workflow, /workflow_dispatch:/);
  assert.doesNotMatch(workflow, /workflow_run:|schedule:|pull_request:/);
  assert.match(workflow, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /branch\.data\.commit\.sha !== context\.sha/);
  assert.match(workflow, /workflow_id: 'ci\.yml'/);
  assert.match(workflow, /head_sha: context\.sha/);
  assert.match(workflow, /run\.head_sha === context\.sha/);
  assert.match(workflow, /run\.event === 'push'/);
  assert.match(workflow, /run\.conclusion === 'success'/);
  assert.match(workflow, /actions: read/);
  assert.match(workflow, /target-branch: main/);
  assert.match(workflow, /group:\s*prepare-release-main/);
  assert.doesNotMatch(workflow, /push:\s*\n\s*branches:/);
  assert.doesNotMatch(workflow, /gh release|createRelease|createRef|docker\/build-push-action/u);
  assert.match(workflow, /googleapis\/release-please-action@[0-9a-f]{40}/u);
  assert.equal(JSON.parse(config).packages['.']['skip-github-release'], true);
});

test('Stable publication requires an explicitly selected verified Nightly and all release lanes', async () => {
  const workflow = await readRepoFile('.github/workflows/release-publish.yml');
  assert.match(workflow, /workflow_call:/u);
  assert.match(workflow, /workflow_dispatch:/u);
  assert.match(workflow, /nightly_tag:[\s\S]*required: true/u);
  assert.doesNotMatch(workflow, /workflow_run:|^  push:|^  schedule:/mu);
  assert.match(workflow, /Stable requires explicit operator dispatch/u);
  assert.match(workflow, /resolveReleasePlan/u);
  assert.match(
    workflow,
    /Revalidate source chain before public release[\s\S]*?verify-ci-promotion\.mjs/u,
  );
  assert.match(workflow, /release-assets\.yml/u);
  assert.match(workflow, /publish-images\.yml/u);
  assert.match(workflow, /release-quality\.yml/u);
  assert.match(
    workflow,
    /macos_signing_mode: \$\{\{ vars\.MACOS_RELEASE_MODE \|\| 'unsigned-pilot' \}\}/u,
  );
  assert.match(workflow, /ensureDraft/u);
  assert.match(workflow, /release-manifest\.json/u);
  assert.match(workflow, /publishDraft/u);
  assert.doesNotMatch(workflow, /gh release edit[^\n]*--draft=false/u);
  assert.match(workflow, /needs\.release-quality\.result == 'success'/u);
  assert.match(workflow, /needs\.finalize\.result == 'success'/u);
  assert.match(workflow, /autorelease: pending/u);
  assert.match(workflow, /autorelease: tagged/u);
  assert.match(workflow, /releasePr\.merge_commit_sha/u);
});

test('release recovery uses an immutable draft or published Nightly instead of arbitrary SHA dispatch', async () => {
  const workflow = await readRepoFile('.github/workflows/release-publish.yml');
  const controller = await readRepoFile('tools/ci-cd-platform/lib/release-lifecycle.cjs');
  assert.match(workflow, /dry_run:[\s\S]*default: true/u);
  assert.match(
    workflowStep(workflow, 'Checkout pinned release control plane'),
    /ref: \$\{\{ github\.workflow_sha \}\}/u,
  );
  assert.match(
    workflowStep(workflow, 'Checkout exact release SHA'),
    /ref: \$\{\{ steps\.plan\.outputs\.sha \}\}/u,
  );
  assert.match(workflow, /verify-ci-promotion\.mjs/u);
  assert.match(controller, /immutable release tag collision/u);
  assert.match(controller, /published releases are immutable/u);
  assert.match(controller, /selected Nightly must be published and prerelease/u);
  assert.match(controller, /no successful exact-SHA main CI/u);
  assert.match(controller, /release tag collision/u);
  assert.match(controller, /already_published/u);
});

test('desktop and Docker release lanes validate source identity through the pinned caller verifier', async () => {
  const [assets, images] = await Promise.all([
    readRepoFile('.github/workflows/release-assets.yml'),
    readRepoFile('.github/workflows/publish-images.yml'),
  ]);

  const desktopControl = workflowStep(assets, 'Checkout release packaging tooling');
  const desktopSource = workflowStep(assets, 'Checkout exact release source');
  const desktopContract = workflowStep(assets, 'Validate release contract');
  assert.match(desktopControl, /ref: \$\{\{ github\.workflow_sha \}\}/u);
  assert.match(desktopSource, /ref: \$\{\{ needs\.prepare-release\.outputs\.release_sha \}\}/u);
  assert.match(
    desktopContract,
    /node \.\.\/release-tooling\/tools\/ci-cd-platform\/release-tools\/prepare-release-source\.mjs/u,
  );

  const dockerSource = workflowStep(images, 'Checkout exact release tooling');
  const dockerControl = workflowStep(images, 'Checkout pinned release promotion verifier');
  const dockerContract = workflowStep(images, 'Validate release contract');
  assert.match(dockerSource, /ref: \$\{\{ needs\.prepare-release\.outputs\.release_sha \}\}/u);
  assert.match(dockerControl, /ref: \$\{\{ github\.workflow_sha \}\}/u);
  assert.match(dockerControl, /path: \.release-promotion-control/u);
  assert.match(
    dockerContract,
    /node \.\/\.release-promotion-control\/tools\/ci-cd-platform\/release-tools\/prepare-release-source\.mjs/u,
  );
  assert.match(dockerContract, /"\$RELEASE_TAG" "\$RELEASE_CHANNEL"/u);
});

test('GitHub Release mutations use the configured operator token instead of the limited Actions integration token', async () => {
  const [publish, assets, images] = await Promise.all([
    readRepoFile('.github/workflows/release-publish.yml'),
    readRepoFile('.github/workflows/release-assets.yml'),
    readRepoFile('.github/workflows/publish-images.yml'),
  ]);

  const expectedScriptToken = 'github-token: ${{ secrets.RELEASE_PLEASE_TOKEN }}';
  const expectedCliToken = 'GH_TOKEN: ${{ secrets.RELEASE_PLEASE_TOKEN }}';
  assert.match(
    workflowStep(publish, 'Require dedicated release API credential'),
    /test -n "\$RELEASE_WRITE_TOKEN"/u,
  );
  for (const name of [
    'Create or validate draft release source',
    'Reconcile release-please labels',
    'Revalidate immutable source and publish',
  ]) {
    assert.ok(workflowStep(publish, name).includes(expectedScriptToken), name);
  }
  for (const name of [
    'Download lane evidence from draft release',
    'Verify the remote Draft contains every manifest-owned Desktop asset',
    'Upload canonical manifests',
  ]) {
    assert.ok(workflowStep(publish, name).includes(expectedCliToken), name);
  }
  for (const name of [
    'Require an existing draft release',
    'Upload the manifest-owned asset set to the draft GitHub Release',
  ]) {
    assert.ok(workflowStep(assets, name).includes(expectedCliToken), name);
  }
  assert.ok(
    workflowStep(images, 'Upload Server evidence to draft release').includes(expectedCliToken),
  );
  for (const lane of [assets, images]) {
    const resolve = workflowStep(lane, 'Resolve exact tag and SHA');
    assert.ok(resolve.includes(expectedScriptToken));
    assert.match(resolve, /resolveReleaseSource/u);
    assert.doesNotMatch(resolve, /git\.getRef/u);
    assert.match(
      workflowStep(lane, 'Checkout pinned release control plane'),
      /github\.workflow_sha/u,
    );
  }
  // Registry auth needs the scoped workflow token and remains unchanged.
  assert.match(images, /password: \$\{\{ github\.token \}\}/u);
});

test('release validation checkouts retain merge-parent history', async () => {
  const [caller, assets, images] = await Promise.all([
    readRepoFile('.github/workflows/release-publish.yml'),
    readRepoFile('.github/workflows/release-assets.yml'),
    readRepoFile('.github/workflows/publish-images.yml'),
  ]);

  const prepareCheckout = workflowStep(caller, 'Checkout exact release SHA');
  const desktopCheckout = workflowStep(assets, 'Checkout exact release source');
  const dockerCheckout = workflowStep(images, 'Checkout exact release tooling');

  assert.match(prepareCheckout, /ref: \$\{\{ steps\.plan\.outputs\.sha \}\}/);
  assert.match(desktopCheckout, /ref: \$\{\{ needs\.prepare-release\.outputs\.release_sha \}\}/);
  assert.match(dockerCheckout, /ref: \$\{\{ needs\.prepare-release\.outputs\.release_sha \}\}/);
  for (const step of [prepareCheckout, desktopCheckout, dockerCheckout]) {
    assert.match(step, /fetch-depth:\s*0/);
  }
});

test('desktop assets and image publishing are reusable retryable lanes, not publish-event or tag-push side effects', async () => {
  const [assets, images] = await Promise.all([
    readRepoFile('.github/workflows/release-assets.yml'),
    readRepoFile('.github/workflows/publish-images.yml'),
  ]);

  for (const workflow of [assets, images]) {
    assert.match(workflow, /workflow_call:/);
    assert.match(workflow, /workflow_dispatch:/);
  }
  assert.doesNotMatch(assets, /release:\s*\n\s*types:\s*\n\s*- published/);
  assert.doesNotMatch(images, /push:\s*\n\s*tags:/);
  assert.match(assets, /desktop-release-manifest\.json/);
  assert.match(images, /docker-release-manifest\.json/);
  assert.doesNotMatch(images, /prod-latest/);
  assert.match(images, /resolveReleaseSource/);
});

test('Windows Desktop release promotion is gated by a real installed N to N+1 updater proof', async () => {
  const [releaseAssets, updateE2E, runner, harness] = await Promise.all([
    readRepoFile('.github/workflows/release-assets.yml'),
    readRepoFile('.github/workflows/desktop-update-e2e.yml'),
    readRepoFile('apps/desktop/scripts/run-windows-update-e2e.ps1'),
    readRepoFile(
      'apps/desktop/src/main/modules/desktop-update/runtime/desktop-update-e2e-harness.ts',
    ),
  ]);

  assert.match(updateE2E, /workflow_call:/u);
  assert.match(updateE2E, /workflow_dispatch:/u);
  assert.match(updateE2E, /runs-on: windows-latest/u);
  assert.match(updateE2E, /Package synthetic N and current N\+1 NSIS fixtures/u);
  assert.match(updateE2E, /\$candidateVersion = \$original\.version/u);
  assert.match(updateE2E, /\$baseVersion = "\$major\.\$minor\.\$\(\$patch - 1\)"/u);
  assert.match(updateE2E, /electron-builder --win nsis --x64 --publish never/u);
  assert.match(updateE2E, /run-windows-update-e2e\.ps1/u);
  assert.match(updateE2E, /desktop-update-installed-e2e\.json/u);
  assert.match(updateE2E, /finalStatus\.phase -ne 'candidate-verified'/u);
  assert.match(updateE2E, /profileRegistrySemanticSha256Before/u);
  assert.match(updateE2E, /preservationSentinelSha256Before/u);
  assert.match(updateE2E, /actions\/upload-artifact@[0-9a-f]{40}/u);
  const packagedSmoke = workflowStep(updateE2E, 'Run Windows packaged runtime smoke');
  assert.match(packagedSmoke, /MEMOFLOW_PACKAGED_EXECUTABLE:/u);
  assert.match(packagedSmoke, /steps\.fixtures\.outputs\.candidate_feed_dir/u);
  assert.match(packagedSmoke, /win-unpacked\\memoflow\.exe/u);
  assert.match(packagedSmoke, /pnpm nx run desktop:test:packaged-smoke/u);
  assert.match(updateE2E, /path: apps\/desktop\/test-results/u);

  assert.match(runner, /MEMOFLOW_DESKTOP_UPDATE_E2E = '1'/u);
  assert.match(runner, /python -ErrorAction Stop/u);
  assert.match(runner, /http\.server/u);
  assert.match(runner, /latest\.yml/u);
  assert.match(runner, /receipt still exists after candidate verification/u);
  assert.match(runner, /Get-InstalledProductVersion/u);
  assert.match(runner, /StartsWith\(\$ExpectedVersion/u);
  assert.match(runner, /Profile registry semantic identity changed across installed update/u);

  assert.match(harness, /options\.env\.CI !== 'true'/u);
  assert.match(harness, /options\.env\.MEMOFLOW_DESKTOP_UPDATE_E2E !== '1'/u);
  assert.match(harness, /provider: 'generic'/u);
  assert.doesNotMatch(harness, /ipcMain|window\.electronAPI/u);

  assert.match(releaseAssets, /windows-installed-update-e2e:/u);
  assert.match(releaseAssets, /uses: \.\/\.github\/workflows\/desktop-update-e2e\.yml/u);
  assert.match(releaseAssets, /ref: \$\{\{ needs\.prepare-release\.outputs\.release_sha \}\}/u);
  const uploadJob = releaseAssets.slice(releaseAssets.indexOf('  upload-release-assets:'));
  assert.match(uploadJob, /- windows-installed-update-e2e/u);
  assert.match(uploadJob, /- build-release-assets/u);
});

test('desktop release evidence installs its locked tooling dependencies before aggregation', async () => {
  const workflow = await readRepoFile('.github/workflows/release-assets.yml');
  const job = workflow.slice(workflow.indexOf('  upload-release-assets:'));
  const setup = workflowStep(job, 'Setup Node.js');
  const install = workflowStep(job, 'Install release tooling dependencies');

  assert.match(setup, /uses: actions\/setup-node@[0-9a-f]{40}/u);
  assert.match(setup, /node-version: \$\{\{ env\.NODE_VERSION \}\}/u);
  assert.match(install, /corepack enable/u);
  assert.match(install, /pnpm install --frozen-lockfile --ignore-scripts/u);
  assert.ok(job.indexOf(setup) < job.indexOf(install));
  assert.ok(job.indexOf(install) < job.indexOf('- name: Build desktop release evidence'));
});

test('targeted Desktop recovery avoids repeat package builds and update gates and preserves Xvfb auth', async () => {
  const [workflow, wrapper, isolation] = await Promise.all([
    readRepoFile('.github/workflows/release-assets.yml'),
    readRepoFile('apps/desktop/scripts/run-linux-packaged-smoke-with-keyring.sh'),
    readRepoFile('apps/desktop/e2e/packaged-runtime/isolated-native-env.ts'),
  ]);
  assert.match(workflow, /recovery_platform:[\s\S]*?default: all/u);
  assert.match(workflow, /RECOVERY_PLATFORM:.*inputs\.recovery_platform/u);
  assert.match(workflow, /desktop_matrix:.*steps\.resolve\.outputs\.desktop_matrix/u);
  assert.match(workflow, /fromJSON\(needs\.prepare-release\.outputs\.desktop_matrix\)/u);
  assert.match(workflow, /desktopBuildPlan\(tag, process\.env\.RECOVERY_PLATFORM\)/u);
  const nightly = 'v1.2.3-nightly.20261227.1';
  const recovery = lifecycle.desktopBuildPlan(nightly, 'macos-arm64');
  assert.equal(recovery.recovery_only, 'true');
  assert.deepEqual(
    JSON.parse(recovery.desktop_matrix).include.map((row) => row.platform),
    ['macos-arm64'],
  );
  assert.throws(
    () => lifecycle.desktopBuildPlan(nightly, 'unknown'),
    /Unsupported recovery platform/u,
  );
  for (const jobName of ['windows-installed-update-e2e', 'upload-release-assets']) {
    const job = workflow.slice(workflow.indexOf('  ' + jobName + ':'));
    assert.match(job, /if: needs\.prepare-release\.outputs\.recovery_only != 'true'/u);
  }
  assert.match(wrapper, /xvfb-run -a -f "\$ephemeral_home\/\.Xauthority"/u);
  assert.match(wrapper, /test -s "\$HOME\/\.Xauthority"/u);
  assert.match(isolation, /TOKEN\|SECRET\|PASSWORD\|CREDENTIAL\|AUTH/u);
});

test('release Windows updater uses selected immutable source tests while standalone recovery supports bounded overlays', async () => {
  const [assets, workflow] = await Promise.all([
    readRepoFile('.github/workflows/release-assets.yml'),
    readRepoFile('.github/workflows/desktop-update-e2e.yml'),
  ]);
  assert.match(assets, /qa_overlay_ref: \$\{\{ needs\.prepare-release\.outputs\.release_sha \}\}/u);
  assert.match(assets, /ref: \$\{\{ needs\.prepare-release\.outputs\.release_sha \}\}/u);
  assert.match(workflow, /qa_overlay_ref:[\s\S]*?type: string/u);
  assert.match(workflow, /recovery_platform:[\s\S]*?default: all/u);
  assert.match(
    workflow,
    /windows-installed-update:[\s\S]*?if: inputs\.recovery_platform != 'linux'/u,
  );
  assert.match(
    workflow,
    /linux-appimage-update:[\s\S]*?if: inputs\.recovery_platform != 'windows'/u,
  );
  assert.match(workflow, /ref: \$\{\{ inputs\.ref \|\| github\.sha \}\}/u);
  assert.doesNotMatch(workflow, /path: release-qa-harness/u);
  assert.match(workflow, /git fetch --no-tags origin \$env:QA_OVERLAY_SHA/u);
  assert.match(workflow, /windows-installed-update:[\s\S]*?timeout-minutes: 50/u);
  const overlay = workflowStep(workflow, 'Overlay only acceptance scripts from newer QA tooling');
  assert.match(overlay, /git diff --name-only \$env:RELEASE_SOURCE_SHA \$env:QA_OVERLAY_SHA/u);
  assert.match(overlay, /git show \$revisionPath/u);
  for (const name of [
    'apps/desktop/src',
    'apps/desktop/package.json',
    'pnpm-lock.yaml',
    'apps/api',
    'apps/web',
    'packages',
  ]) {
    assert.ok(overlay.includes(name), name);
  }
  for (const name of [
    'run-windows-update-e2e.ps1',
    'workspace-ipc.spec.mts',
    'packaged-runtime/provider-layout-window.spec.ts',
    'packaged-runtime/isolated-native-env.ts',
    'support/t3-surface.ts',
    'profile-access.ts',
    'installed-native-provenance.ts',
  ]) {
    assert.ok(overlay.includes(name), name);
  }
  assert.doesNotMatch(overlay, /continue-on-error: true|\|\| true/u);
  const verify = workflowStep(workflow, 'Verify installed updater evidence');
  assert.match(verify, /installedExecutableSha256/u);
  assert.match(workflow, /Run one installed Windows Workspace and Native acceptance suite/u);
});

test('desktop release aggregation selects only platform assets from mixed run artifacts', async () => {
  const workflow = await readRepoFile('.github/workflows/release-assets.yml');
  const job = workflow.slice(workflow.indexOf('  upload-release-assets:'));
  const download = workflowStep(job, 'Download build artifacts');
  assert.match(download, /needs\.prepare-release\.outputs\.desktop_artifacts/u);
  const active = ['desktop-windows-x64', 'desktop-linux-x64'];
  const all = [...active, 'desktop-macos-x64', 'desktop-macos-arm64'];
  const artifacts = [
    ...all,
    'desktop-update-installed-e2e-windows',
    'desktop-update-installed-e2e-linux-appimage',
    'desktop-update-feed-evidence',
    'desktop-update-rollout-evidence',
  ];
  for (const [tag, expected] of [
    // macOS packaging is paused for both channels (#1929); Stable and Nightly
    // build Windows and Linux only.
    ['v1.2.3', active],
    ['v1.2.3-nightly.20261227.1', active],
  ]) {
    const plan = lifecycle.desktopBuildPlan(tag, 'all');
    assert.equal(plan.recovery_only, 'false');
    assert.deepEqual(
      JSON.parse(plan.desktop_matrix).include.map((row) => 'desktop-' + row.platform),
      expected,
    );
    const pattern = plan.desktop_artifacts;
    assert.deepEqual(
      artifacts.filter((name) => matchesGlob(name, pattern)),
      expected,
    );
  }
});

test('desktop packaging has one stable product identity and one native rebuild owner', async () => {
  const [rootPackageText, packageText, builderText, projectText, workflow, nativeRebuildHelper] =
    await Promise.all([
      readRepoFile('package.json'),
      readRepoFile('apps/desktop/package.json'),
      readRepoFile('apps/desktop/electron-builder.json5'),
      readRepoFile('apps/desktop/project.json'),
      readRepoFile('.github/workflows/release-assets.yml'),
      readRepoFile('apps/desktop/scripts/rebuild-native-dependencies.mjs'),
    ]);
  const rootPackageJson = JSON.parse(rootPackageText);
  const packageJson = JSON.parse(packageText);
  const project = JSON.parse(projectText);

  assert.equal(packageJson.productName, 'MemoFlow');
  assert.equal(packageJson.desktopName, 'memoflow.desktop');
  assert.equal(packageJson.dependencies['dotenv-expand'], '13.0.0');
  assert.equal(packageJson.devDependencies['@electron/rebuild'], undefined);
  // Keep the standalone NSIS harness independent of workspace dependencies.
  const { getStaticJSONValue, parseJSON } = await import('jsonc-eslint-parser');
  const builder = getStaticJSONValue(parseJSON(builderText, { jsonSyntax: 'JSON5' }));
  assert.equal(builder.appId, 'com.memoflow.app');
  assert.equal(builder.productName, packageJson.productName);
  assert.equal(builder.executableName, 'memoflow');
  assert.equal(builder.extraMetadata.desktopName, packageJson.desktopName);
  assert.equal(builder.linux.syncDesktopName, true);
  assert.equal(builder.npmRebuild, false);
  // Electron is pinned in three places. The release lanes check out
  // release-tooling and release-source separately, so the packaging pin in
  // electron-builder.json5 cannot be derived from a single package.json: drift
  // between them silently packages the wrong runtime or rebuilds native modules
  // against the wrong ABI. Every pin moves together in one commit or this fails.
  const electronPins = {
    'package.json devDependencies.electron': rootPackageJson.devDependencies?.electron,
    'apps/desktop/package.json devDependencies.electron': packageJson.devDependencies?.electron,
    'electron-builder.json5 electronVersion': builder.electronVersion,
  };
  const pinnedElectronVersions = new Set(Object.values(electronPins));
  assert.equal(
    pinnedElectronVersions.size,
    1,
    `Electron version pins drifted apart: ${JSON.stringify(electronPins)}`,
  );
  const [pinnedElectronVersion] = pinnedElectronVersions;
  assert.match(pinnedElectronVersion, /^\d+\.\d+\.\d+$/u);
  // electron-builder and its squirrel target are a paired pin: the app-builder-lib
  // peer resolution breaks when only one of them moves.
  assert.equal(
    packageJson.devDependencies?.['electron-builder-squirrel-windows'],
    packageJson.devDependencies?.['electron-builder'],
  );
  // better-sqlite3 is rebuilt for the Electron ABI, so it must stay an exact pin
  // and stay inside the rebuild helper's module list.
  const betterSqlite3Pin = packageJson.dependencies?.['better-sqlite3'];
  assert.match(betterSqlite3Pin, /^\d+\.\d+\.\d+$/u);
  // The native rebuild helper reads electronVersion from package.json instead of
  // duplicating it, so it must not regress into its own literal.
  assert.doesNotMatch(nativeRebuildHelper, /electronVersion\s*[:=]\s*['"]\d/u);
  assert.equal(builder.win.icon, '../../packages/assets/dist/images/logos/MemoFlow.ico');
  assert.equal(builder.linux.icon, '../../packages/assets/dist/images/logos/MemoFlow-512.png');
  // Tray and window icons must ship as real files. @memoflow/assets is bundled
  // into the Electron main chunk, so its dist/ tree never reaches app.asar and
  // the packaged runtime silently fell back to an inline SVG tray icon.
  const logos = builder.extraResources.find((entry) => entry.to === 'assets/images/logos');
  assert.equal(logos?.from, '../../packages/assets/src/images/logos');
  for (const iconFile of [
    'MemoFlow.ico',
    'MemoFlow-Tray-Windows-16.png',
    'MemoFlow-Tray-Windows-32.png',
    'MemoFlow-32.png',
    'MemoFlow-512.png',
  ]) {
    assert.ok(
      logos?.filter.includes(iconFile),
      `packaged tray/window icon resource missing from electron-builder config: ${iconFile}`,
    );
  }
  for (const [from, to] of [
    ['../../packages/database', 'node_modules/@memoflow/database'],
    ['../../node_modules/dotenv-expand', 'node_modules/dotenv-expand'],
  ]) {
    assert.ok(
      builder.files.some((entry) => entry.from === from && entry.to === to),
      from,
    );
  }
  // The packaged app stages the pinned T3 runtime next to the product build;
  // the native rebuild owner stays a single separate target.
  assert.ok(project.targets['prepare-dev'].dependsOn.includes('t3-build'));
  assert.deepEqual(project.targets['package-developer'].dependsOn, ['build', 't3-build']);
  assert.deepEqual(project.targets.package.dependsOn, ['build', 't3-build']);
  assert.deepEqual(project.targets.dist.dependsOn, ['build', 't3-build']);
  assert.match(project.targets.package.options.commands[0], /rebuild-native-dependencies\.mjs/);
  assert.match(project.targets.dist.options.commands[0], /rebuild-native-dependencies\.mjs/);
  assert.match(
    project.targets['native-rebuild'].options.command,
    /rebuild-native-dependencies\.mjs/,
  );

  assert.match(workflow, /Checkout release packaging tooling/);
  assert.match(workflow, /ref: \$\{\{ github\.workflow_sha \}\}/);
  assert.match(workflow, /path: release-tooling/);
  assert.match(workflow, /Checkout exact release source/);
  assert.match(workflow, /path: release-source/);
  assert.match(workflow, /release-tooling\/apps\/desktop\/electron-builder\.json5/);
  const resolverStep = workflowStep(workflow, 'Resolve packaged Desktop executable');
  assert.match(
    resolverStep,
    /release-tooling\/apps\/desktop\/scripts\/resolve-packaged-executable\.mjs/,
  );
  assert.doesNotMatch(
    resolverStep,
    /node \.\/apps\/desktop\/scripts\/resolve-packaged-executable\.mjs/u,
  );
  assert.doesNotMatch(workflow, /desktop:dist/);
  assert.doesNotMatch(workflow, /npm_config_msvs_version/);
  assert.match(workflow, /msbuild-architecture: x64/);
  const nativeRebuild = workflowStep(workflow, 'Rebuild native dependencies for Electron');
  assert.match(nativeRebuild, /working-directory: release-source/u);
  assert.match(
    nativeRebuild,
    /release-tooling\/apps\/desktop\/scripts\/rebuild-native-dependencies\.mjs/u,
  );
  assert.match(nativeRebuild, /--workspace-root/u);
  assert.match(nativeRebuild, /matrix\.platform_os/u);
  assert.match(nativeRebuild, /matrix\.arch/u);
  assert.doesNotMatch(nativeRebuild, /if: runner\.os == 'Windows'/u);
  assert.match(nativeRebuildHelper, /projectRootPath: workspaceRoot/u);
  const runtime = await import(
    new URL('../../../apps/desktop/runtime-external.config.mjs', import.meta.url)
  );
  assert.deepEqual(
    Object.keys(packageJson.dependencies)
      .filter((name) => name.startsWith('@memoflow/'))
      .sort(),
    [...runtime.electronExternalWorkspacePackages].sort(),
  );
  for (const name of [
    ...runtime.electronNativeRuntimePackages,
    ...runtime.electronJsExternalPackages,
  ]) {
    assert.ok(packageJson.dependencies[name], name);
  }

  assert.deepEqual(runtime.electronRebuildModules, ['argon2', 'better-sqlite3']);
  assert.deepEqual(runtime.electronNativeRuntimePackages, [
    ...runtime.electronRebuildModules,
    'libsql',
  ]);
  assert.deepEqual(runtime.electronNativeModules, ['electron', ...runtime.electronRebuildModules]);
  const verifyPackage = await readRepoFile('apps/desktop/scripts/verify-packaged-runtime-deps.mjs');
  assert.match(verifyPackage, /electronRebuildModules\.filter/u);
  assert.match(nativeRebuildHelper, /onlyModules: electronRebuildModules/u);
  assert.match(nativeRebuildHelper, /for \(const moduleName of electronRebuildModules\)/u);
  assert.match(nativeRebuildHelper, /mode: 'sequential'/u);
  assert.match(nativeRebuildHelper, /modules-found/u);
  assert.match(nativeRebuildHelper, /Electron rebuild did not discover required native module/u);
});

test('release image promotion preserves the candidate top-level digest without OCI wrapper rebuilds', async () => {
  const workflow = await readRepoFile('.github/workflows/publish-images.yml');

  assert.match(
    workflow,
    /registry-operation-retry\.sh docker buildx imagetools create --prefer-index=false/u,
  );
  assert.match(workflow, /Manifest\.Digest/u);
  assert.doesNotMatch(workflow, /docker\/build-push-action/u);
  assert.doesNotMatch(workflow, /provenance:\s*(?:true|false)|sbom:\s*(?:true|false)/u);
});

test('release tooling exposes fail-closed identity and evidence builders', async () => {
  const [contract, desktop, docker, aggregate] = await Promise.all([
    readRepoFile('tools/ci-cd-platform/release-tools/release-contract.mjs'),
    readRepoFile('tools/ci-cd-platform/release-tools/create-desktop-manifest.mjs'),
    readRepoFile('tools/ci-cd-platform/release-tools/create-docker-manifest.mjs'),
    readRepoFile('tools/ci-cd-platform/release-tools/build-release-manifest.mjs'),
  ]);
  assert.match(contract, /release identity mismatch/);
  assert.match(contract, /CHANGELOG\.md has no release heading/);
  assert.match(desktop, /sha256/);
  assert.match(docker, /CANDIDATE_MANIFEST/);
  assert.match(aggregate, /release identity mismatch/);
  assert.match(aggregate, /docker CI run mismatch/);
  assert.match(aggregate, /docker release candidate-set binding mismatch/);
});

test('release image publication carbon-copies one exact candidate to China ACR and global GHCR without rebuild', async () => {
  const [workflow, caller] = await Promise.all([
    readRepoFile('.github/workflows/publish-images.yml'),
    readRepoFile('.github/workflows/release-publish.yml'),
  ]);

  assert.match(workflow, /packages:\s*write/);
  assert.match(caller, /packages:\s*write/);
  assert.match(workflow, /verifyPublishedNightly/u);
  assert.match(workflow, /CANDIDATE_MANIFEST: reports\/candidate\/candidate-set-v1\.json/u);
  assert.match(workflow, /verify-ci-promotion\.mjs/u);
  assert.match(workflow, /candidate-manifest\.mjs --validate/u);
  assert.match(workflow, /name: Login to ACR/u);
  assert.match(workflow, /name: Login to GHCR/u);
  assert.match(workflow, /Preflight immutable candidate and release-tag collisions/u);
  assert.match(workflow, /Carbon-copy candidate digests to release tags/u);
  assert.match(
    workflow,
    /registry-operation-retry\.sh docker buildx imagetools create --prefer-index=false/u,
  );
  assert.match(workflow, /Verify release tags preserve candidate digests/u);
  assert.doesNotMatch(workflow, /docker\/build-push-action/u);
  assert.doesNotMatch(workflow, /ci-build-artifacts/u);
  assert.doesNotMatch(workflow, /restore-runtime-closure/u);
  assert.doesNotMatch(workflow, /Dockerfile\.(?:api|web)/u);
  assert.match(workflow, /candidate-set-v1\.json docker-release-manifest\.json/u);
  assert.match(caller, /ci_run_id:\s*\$\{\{ needs\.resolve\.outputs\.ci_run_id \}\}/u);
  assert.match(caller, /candidate-set-v1\.json/u);
});

test('production compose allows China-mirrored runtime dependencies without changing service contracts', async () => {
  const compose = await readRepoFile('docker-compose.prod.yml');

  assert.match(compose, /image: \$\{POSTGRES_IMAGE:-postgres:18\}/);
  assert.match(compose, /image: \$\{REDIS_IMAGE:-redis:8-alpine\}/);
  assert.match(compose, /image: \$\{CADDY_IMAGE:-caddy:2-alpine\}/);
  assert.match(compose, /image: \$\{POWERSYNC_IMAGE:-journeyapps\/powersync-service:1\.25\.0\}/);
  assert.match(compose, /image: \$\{WATCHTOWER_IMAGE:-containrrr\/watchtower\}/);
  assert.match(compose, /image: \$\{MIGRATOR_IMAGE:-\$\{REGISTRY:/);
  assert.match(compose, /image: \$\{API_IMAGE:-\$\{REGISTRY:/);
  assert.match(compose, /image: \$\{WEB_IMAGE:-\$\{REGISTRY:/);
});

test('runtime dependencies are digest-pinned and mirrored to both China and global registries', async () => {
  const [workflow, configText] = await Promise.all([
    readRepoFile('.github/workflows/mirror-runtime-images.yml'),
    readRepoFile('tools/ci-cd-platform/runtime-image-mirrors.json'),
  ]);
  const config = JSON.parse(configText);
  assert.deepEqual(config.images.map((entry) => entry.name).sort(), [
    'memoflow-caddy',
    'memoflow-postgres',
    'memoflow-powersync',
    'memoflow-redis',
  ]);
  assert.equal(config.schemaVersion, 2);
  for (const entry of config.images) {
    assert.match(entry.source, /@sha256:[a-f0-9]{64}$/);
    assert.deepEqual(entry.platforms, ['linux/amd64', 'linux/arm64']);
    assert.match(entry.tag, /^[a-z0-9][a-z0-9._-]+$/);
    const upstreamDigest = entry.source.split('@sha256:')[1];
    assert.match(upstreamDigest, /^[a-f0-9]{64}$/u);
    const mirrorDigest = entry.mirrorDigest?.replace('sha256:', '') ?? upstreamDigest;
    assert.equal(entry.tag.endsWith(mirrorDigest.slice(0, 12)), true);
  }
  const powersync = config.images.find((entry) => entry.name === 'memoflow-powersync');
  assert.equal(
    powersync.source,
    'docker.io/journeyapps/powersync-service@sha256:bf46f66e5dcc8f6a084de02ab51155dfa655bc610aa95009fff1c36f949c0acf',
  );
  assert.equal(powersync.tag, '1.25.0-oci-43465dad45e6');
  assert.equal(
    powersync.mirrorDigest,
    'sha256:43465dad45e663cbf968494c0eaded002d4ad7ac1af9359dee6df06c8821715a',
  );
  const [powersyncBake, developmentCompose] = await Promise.all([
    readRepoFile('docker/powersync/Dockerfile.bake'),
    readRepoFile('docker-compose.yml'),
  ]);
  assert.match(powersyncBake, /FROM journeyapps\/powersync-service:1\.25\.0/u);
  assert.doesNotMatch(powersyncBake, /powersync-service:latest/u);
  const { services } = YAML.parse(developmentCompose, { merge: true });
  for (const suffix of ['dev', 'test']) {
    const service = services['powersync-' + suffix];
    const database = 'postgres-' + suffix;
    assert.equal(service.image, 'journeyapps/powersync-service:1.25.0');
    assert.equal(service.environment.PS_SOURCE_HOSTNAME, database);
    assert.equal(service.environment.PS_STORAGE_HOSTNAME, database);
    assert.equal(service.depends_on[database].condition, 'service_healthy');
    for (const profile of service.profiles) {
      assert.ok(services[database].profiles.includes(profile), profile);
    }
  }
  assert.doesNotMatch(developmentCompose, /powersync-service:latest/u);
  assert.match(workflow, /push:\s*\n\s*branches:\s*\[main\]/);
  assert.match(workflow, /runtime-image-mirrors\.json/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /packages:\s*write/);
  assert.match(workflow, /Login to ACR/);
  assert.match(workflow, /Login to GHCR/);
  assert.match(workflow, /skopeo copy --all --preserve-digests/);
  assert.equal((workflow.match(/skopeo copy --all --preserve-digests/g) ?? []).length, 5);
  assert.match(workflow, /verify-oci-platforms\.mjs/u);
  assert.doesNotMatch(workflow, /docker buildx imagetools create/u);
  assert.match(workflow, /oci:\$layout:curated/u);
  assert.match(workflow, /--layout/u);
  assert.match(workflow, /curate-oci-index\.mjs/u);
  assert.match(workflow, /china_digest/);
  assert.match(workflow, /global_digest/);
  assert.match(workflow, /source_digest/);
});

test('release candidate images and production controls require exact OCI amd64+arm64 indexes', async () => {
  const candidate = await readRepoFile('.github/workflows/candidate-publish.yml');
  const selector = await readRepoFile('.github/workflows/deploy-production.yml');
  assert.match(candidate, /setup-qemu-action@[0-9a-f]{40}/u);
  assert.match(candidate, /platforms: linux\/amd64,linux\/arm64/u);
  assert.match(candidate, /verify-oci-platforms\.mjs/u);
  assert.match(selector, /platforms: linux\/amd64,linux\/arm64/u);
  assert.match(selector, /verify-oci-platforms\.mjs/u);
});

test('Desktop release matrix builds Windows and Linux while macOS is paused, with fail-closed receipts', async () => {
  const [workflow, builder, signedBuilder, receipt, manifest, signingPolicy, trustVerifier] =
    await Promise.all([
      readRepoFile('.github/workflows/release-assets.yml'),
      readRepoFile('apps/desktop/electron-builder.json5'),
      readRepoFile('apps/desktop/electron-builder.macos-signed.json5'),
      readRepoFile('tools/ci-cd-platform/release-tools/write-desktop-platform-receipt.mjs'),
      readRepoFile('tools/ci-cd-platform/release-tools/create-desktop-manifest.mjs'),
      readRepoFile('tools/ci-cd-platform/release-tools/macos-signing-policy.mjs'),
      readRepoFile('tools/ci-cd-platform/release-tools/verify-macos-trust.mjs'),
    ]);

  // macOS packaging is paused for both channels (#1929), so the active Stable
  // (and Nightly) build matrix is Windows x64 and Linux x64 only.
  const targets = JSON.parse(lifecycle.desktopBuildPlan('v1.2.3').desktop_matrix).include;
  assert.deepEqual(
    targets.map(({ os, builder_args }) => [os, builder_args]),
    [
      ['windows-latest', '--win nsis zip --x64'],
      ['ubuntu-latest', '--linux AppImage deb rpm --x64'],
    ],
  );
  // The full target catalog (including paused macOS rows) remains defined for
  // single-platform recovery; verify each row's identity and signing policy via
  // the recovery selector.
  const catalog = [
    ['windows-x64', 'windows-latest', '--win nsis zip --x64', 'unsigned'],
    ['linux-x64', 'ubuntu-latest', '--linux AppImage deb rpm --x64', 'unsigned'],
    ['macos-x64', 'macos-15-intel', '--mac dmg zip --x64', 'macos-policy'],
    ['macos-arm64', 'macos-15', '--mac dmg zip --arm64', 'macos-policy'],
  ];
  for (const [platform, os, builderArgs, signingState] of catalog) {
    const [row] = JSON.parse(lifecycle.desktopBuildPlan('v1.2.3', platform).desktop_matrix).include;
    assert.equal(row.platform, platform);
    assert.equal(row.os, os);
    assert.equal(row.builder_args, builderArgs);
    assert.equal(row.signing_state, signingState);
    assert.equal(row.platform, row.platform_os + '-' + row.arch);
  }
  assert.equal(
    targets.find((row) => row.platform_os === 'linux').runtime_executable_kind,
    'installed-deb',
  );
  assert.match(manifest, /lifecycle\.desktopPlatforms\(tag\)/u);
  assert.match(workflow, /macos_signing_mode:[\s\S]*?default: unsigned-pilot/);
  assert.match(
    workflow,
    /Desktop signing policy did not emit explicit signing_state and signed_mode outputs/u,
  );
  assert.match(workflow, /- signed-notarized/);
  assert.match(workflow, /Resolve Desktop signing policy/);
  assert.match(workflow, /Prepare protected macOS signing credentials/);
  assert.match(workflow, /MACOS_CSC_LINK: \$\{\{ secrets\.MACOS_CSC_LINK \}\}/);
  assert.match(workflow, /MACOS_APPLE_API_KEY_P8: \$\{\{ secrets\.MACOS_APPLE_API_KEY_P8 \}\}/);
  assert.match(workflow, /CSC_IDENTITY_AUTO_DISCOVERY: 'false'/);
  assert.match(workflow, /CSC_IDENTITY_AUTO_DISCOVERY: 'true'/);
  assert.match(workflow, /electron-builder\.macos-signed\.json5/);
  assert.match(workflow, /Verify signed\/notarized macOS trust/);
  assert.match(workflow, /reports\/ci-cd-platform\/desktop-trust/);
  assert.match(workflow, /write-desktop-platform-receipt\.mjs/);
  assert.match(workflow, /resolve-desktop-release-assets\.mjs/);
  assert.match(workflow, /verify-desktop-release-assets\.mjs/);
  assert.match(builder, /\$\{productName\}-macOS-\$\{arch\}-\$\{version\}/);
  assert.match(signedBuilder, /forceCodeSigning:\s*true/);
  assert.match(signedBuilder, /hardenedRuntime:\s*true/);
  assert.match(signedBuilder, /notarize:\s*true/);
  assert.match(signingPolicy, /signed-notarized/);
  assert.match(signingPolicy, /MACOS_APPLE_API_KEY_P8/);
  assert.match(trustVerifier, /Developer ID Application/);
  assert.match(trustVerifier, /Notarized Developer ID/);
  assert.match(trustVerifier, /stapler/);
  assert.match(trustVerifier, /spctl/);
  assert.match(receipt, /signed-notarized/);
  assert.match(receipt, /macOS trust receipt/);
  assert.match(manifest, /missing required Desktop platform/);
  assert.match(manifest, /duplicate Desktop release asset name/);
});

test('touched V3 release workflows pin external actions by immutable commit', async () => {
  const workflows = await Promise.all([
    readRepoFile('.github/workflows/release-please.yml'),
    readRepoFile('.github/workflows/release-assets.yml'),
    readRepoFile('.github/workflows/release-publish.yml'),
    readRepoFile('.github/workflows/publish-images.yml'),
  ]);
  for (const workflow of workflows) {
    const externalUses = [...workflow.matchAll(/uses:\s+([^./\s][^@\s]+)@([^\s#]+)/gu)];
    assert.ok(externalUses.length > 0);
    for (const [, action, ref] of externalUses) {
      assert.match(ref, /^[0-9a-f]{40}$/u, `${action} must use a full commit SHA`);
    }
  }
});

test('CI has one long-lived main branch target and full-main policy is encoded by the manifest generator', async () => {
  const [workflow, generator] = await Promise.all([
    readRepoFile('.github/workflows/ci.yml'),
    readRepoFile('tools/ci-cd-platform/generate-delivery-manifest.mjs'),
  ]);
  assert.equal((workflow.match(/branches:\s*\[main\]/gu) ?? []).length, 1);
  assert.match(
    workflow,
    /pull_request:\s*\n\s*branches: \[main, feat\/system-wide-vnext-convergence(?:, test\/1165-p1-parity-b5)?(?:, 'ci\/slim-\**')?\]/u,
  );
  assert.doesNotMatch(workflow, /develop/u);
  assert.match(generator, /event === 'push' && ref === 'refs\/heads\/main'/u);
});

test('Desktop upload and release publication are manifest-owned and verify the remote asset set', async () => {
  const [assets, publish] = await Promise.all([
    readRepoFile('.github/workflows/release-assets.yml'),
    readRepoFile('.github/workflows/release-publish.yml'),
  ]);
  const upload = workflowStep(
    assets,
    'Upload the manifest-owned asset set to the draft GitHub Release',
  );
  assert.match(upload, /resolve-desktop-release-assets\.mjs/);
  assert.match(upload, /expected_count=.*\.assets \| length/);
  assert.match(upload, /verify-desktop-release-assets\.mjs/);
  assert.match(upload, /gh release view .*--json apiUrl/u);
  assert.match(upload, /gh api "\$release_api_url"/u);
  assert.doesNotMatch(upload, /releases\/tags\//u);
  assert.doesNotMatch(upload, /find artifacts.*-name/);

  const remoteGate = workflowStep(
    publish,
    'Verify the remote Draft contains every manifest-owned Desktop asset',
  );
  assert.match(remoteGate, /gh release view .*--json apiUrl/u);
  assert.match(remoteGate, /gh api "\$release_api_url"/u);
  assert.doesNotMatch(remoteGate, /releases\/tags\//u);
  assert.match(remoteGate, /verify-desktop-release-assets\.mjs/);
  assert.ok(
    publish.indexOf('Verify the remote Draft contains every manifest-owned Desktop asset') <
      publish.indexOf('Upload canonical manifests'),
  );
  for (const workflow of [assets, publish]) {
    for (const [, action, ref] of workflow.matchAll(/uses:\s+([^./\s][^@\s]+)@([^\s#]+)/gu)) {
      assert.match(ref, /^[0-9a-f]{40}$/u, `${action} must use a full commit SHA`);
    }
  }
});

test('Desktop release runtime gates execute before receipts and cannot be bypassed', async () => {
  const [workflow, receipt, manifest, helper, packagedSpec] = await Promise.all([
    readRepoFile('.github/workflows/release-assets.yml'),
    readRepoFile('tools/ci-cd-platform/release-tools/write-desktop-platform-receipt.mjs'),
    readRepoFile('tools/ci-cd-platform/release-tools/create-desktop-manifest.mjs'),
    readRepoFile('apps/desktop/scripts/run-linux-packaged-smoke-with-keyring.sh'),
    readRepoFile('apps/desktop/e2e/packaged-runtime/packaged-runtime.spec.ts'),
  ]);

  const unsignedPackageIndex = workflow.indexOf(
    '- name: Package unsigned/default desktop application',
  );
  const signedPackageIndex = workflow.indexOf('- name: Package signed/notarized macOS application');
  const dmgNotarizeIndex = workflow.indexOf('- name: Notarize and staple signed macOS DMG');
  const trustIndex = workflow.indexOf('- name: Verify signed/notarized macOS trust');
  const cleanupIndex = workflow.indexOf('- name: Remove temporary macOS notarization key');
  const packagedSmokeIndex = workflow.indexOf('- name: Run packaged Desktop runtime smoke');
  const diagnosticsIndex = workflow.indexOf('- name: Upload Desktop runtime diagnostics');
  const installDebIndex = workflow.indexOf('- name: Install Linux Debian package');
  const installedSmokeIndex = workflow.indexOf('- name: Run installed Linux Debian runtime smoke');
  const receiptIndex = workflow.indexOf('- name: Write Desktop platform receipt');
  const uploadIndex = workflow.indexOf('- name: Upload build artifacts');
  assert.ok(unsignedPackageIndex < packagedSmokeIndex);
  assert.ok(signedPackageIndex < dmgNotarizeIndex);
  assert.ok(dmgNotarizeIndex < trustIndex);
  assert.ok(trustIndex < cleanupIndex);
  assert.ok(cleanupIndex < packagedSmokeIndex);
  assert.ok(packagedSmokeIndex < diagnosticsIndex);
  assert.ok(diagnosticsIndex < installDebIndex);
  assert.ok(installDebIndex < installedSmokeIndex);
  assert.ok(installedSmokeIndex < receiptIndex);
  assert.ok(receiptIndex < uploadIndex);

  const packagedSmoke = workflowStep(workflow, 'Run packaged Desktop runtime smoke');
  const diagnostics = workflowStep(workflow, 'Upload Desktop runtime diagnostics');
  const installedSmoke = workflowStep(workflow, 'Run installed Linux Debian runtime smoke');
  const installDeb = workflowStep(workflow, 'Install Linux Debian package');
  assert.match(installDeb, /deb_path="\$\(realpath/u);
  assert.match(installDeb, /apt-get install -y "\$deb_path"/u);
  assert.match(installDeb, /test -f \/opt\/MemoFlow\/resources\/package-type/u);
  assert.match(installDeb, /test "\$\(cat \/opt\/MemoFlow\/resources\/package-type\)" = 'deb'/u);
  assert.doesNotMatch(installDeb, /continue-on-error\s*:\s*true|\|\|\s*true/u);
  assert.doesNotMatch(installDeb, /apt-get install -y "\$\{debs\[0\]\}"/u);
  for (const step of [packagedSmoke, installedSmoke]) {
    assert.match(step, /timeout-minutes:\s*5/u);
    assert.doesNotMatch(step, /continue-on-error\s*:\s*true/u);
    assert.doesNotMatch(step, /\|\|\s*true/u);
  }
  assert.match(
    packagedSmoke,
    /release-tooling\/apps\/desktop\/scripts\/run-linux-packaged-smoke-with-keyring/u,
  );
  assert.match(packagedSmoke, /MEMOFLOW_PACKAGED_SMOKE_WORKSPACE_ROOT:[^\n]*release-source/u);
  assert.doesNotMatch(
    packagedSmoke,
    /\.\/apps\/desktop\/scripts\/run-linux-packaged-smoke-with-keyring/u,
  );
  assert.match(diagnostics, /if: failure\(\)/u);
  assert.match(diagnostics, /desktop-runtime-diagnostics-\$\{\{ matrix\.platform \}\}/u);
  assert.match(diagnostics, /release-source\/apps\/desktop\/test-results/u);
  assert.match(
    installedSmoke,
    /release-tooling\/apps\/desktop\/scripts\/run-linux-packaged-smoke-with-keyring/u,
  );
  assert.match(installedSmoke, /MEMOFLOW_PACKAGED_SMOKE_WORKSPACE_ROOT:[^\n]*release-source/u);
  assert.match(helper, /test:packaged-smoke/u);
  assert.match(helper, /MEMOFLOW_PACKAGED_SMOKE_WORKSPACE_ROOT/u);
  assert.match(helper, /Invalid packaged-smoke workspace root/u);
  assert.match(
    helper,
    /timeout --signal=TERM --kill-after=15s "\$\{MEMOFLOW_CI_KEYRING_TIMEOUT_SECONDS:-240\}s"[\s\S]*?xvfb-run -a -f "[^"]+" dbus-run-session -- bash -lc/u,
  );
  // The outer session timeout must outlive the Playwright test budget so the
  // spec reports the real failure instead of the wrapper replacing it with
  // `exit 124`; no shorter inner timeout may wrap the Nx run again.
  const outerTimeoutSeconds = Number(
    helper.match(/MEMOFLOW_CI_KEYRING_TIMEOUT_SECONDS:-(\d+)\}s/u)?.[1],
  );
  const packagedSpecTimeoutSeconds = Number(
    packagedSpec.match(/test\.setTimeout\((\d+)_000\)/u)?.[1],
  );
  assert.ok(outerTimeoutSeconds > packagedSpecTimeoutSeconds);
  assert.doesNotMatch(helper, /timeout[^\n]*\b150s\b/u);
  assert.match(
    helper,
    /node "\$MEMOFLOW_WORKSPACE_ROOT\/node_modules\/nx\/dist\/bin\/nx\.js"[\s\S]*?run desktop:test:packaged-smoke --outputStyle=static/u,
  );
  assert.match(helper, /gnome-keyring-daemon --login --components=secrets/u);
  assert.match(helper, /gnome-keyring-daemon --start --components=secrets/u);
  assert.match(helper, /--control-directory="\$control_dir"/u);
  assert.match(helper, /GNOME_KEYRING_CONTROL/u);
  assert.doesNotMatch(helper, /login\.keyring/u);
  assert.doesNotMatch(helper, /gnome-keyring-daemon --unlock/u);
  assert.match(helper, /org\.freedesktop\.DBus\.GetNameOwner/u);
  assert.match(packagedSpec, /ROUTE_READY_TIMEOUT_MS = 45_000/u);
  assert.match(packagedSpec, /SETTINGS_READY_TIMEOUT_MS = 45_000/u);
  assert.match(packagedSpec, /getByTestId\('shell-settings-dialog'\)\)\.toBeVisible/u);
  assert.match(packagedSpec, /getByTestId\('user-settings-view'\)/u);
  assert.match(packagedSpec, /getByTestId\('settings-content-scroll'\)/u);
  assert.match(packagedSpec, /close-timeout/u);
  assert.match(packagedSpec, /kill\('SIGKILL'\)/u);
  assert.match(workflow, /gnome-keyring/u);
  assert.match(
    workflow,
    /write-desktop-platform-receipt\.mjs[\s\S]*?packaged-electron-playwright[\s\S]*?runtime_executable_kind/u,
  );
  assert.match(receipt, /schemaVersion:\s*2/u);
  assert.match(receipt, /runtimeValidation/u);
  assert.match(receipt, /runtime validation must pass/u);
  assert.match(manifest, /runtime validation missing or failed/u);
  assert.match(helper, /org\.freedesktop\.secrets/u);
  assert.match(helper, /MEMOFLOW_PACKAGED_USE_GNOME_KEYRING=1/u);
  assert.match(
    helper,
    /xvfb-run -a -f "\$ephemeral_home\/\.Xauthority" dbus-run-session -- bash -lc/u,
  );
  assert.ok(helper.indexOf('xvfb-run -a -f') < helper.indexOf('gnome-keyring-daemon --login'));
  assert.ok(
    helper.indexOf('gnome-keyring-daemon --login') < helper.indexOf('gnome-keyring-daemon --start'),
  );
  assert.ok(helper.indexOf('gnome-keyring-daemon --start') < helper.indexOf('secret-tool store'));
  assert.match(helper, /timeout --signal=TERM --kill-after=2s 10s[\s\S]*?secret-tool store/u);
  assert.match(helper, /secret-tool store/u);
  assert.match(helper, /secret-tool lookup/u);
  assert.match(workflow, /libglib2\.0-bin/u);
  assert.doesNotMatch(helper, /setUsePlainTextEncryption|password-store=basic/u);
});

test('Windows release uses one exact-installed Native and Workspace acceptance pass after updater proof', async () => {
  const workflow = await readRepoFile('.github/workflows/desktop-update-e2e.yml');
  assert.match(workflow, /workflow_dispatch:/u);
  assert.match(workflow, /ref: \$\{\{ inputs\.ref \|\| github\.sha \}\}/u);
  assert.equal((workflow.match(/pnpm exec playwright test e2e\//gu) ?? []).length, 1);

  const packageAt = workflow.indexOf('- name: Package synthetic N and current N+1 NSIS fixtures');
  const updaterAt = workflow.indexOf('- name: Run installed Windows updater proof');
  const receiptAt = workflow.indexOf('- name: Verify installed updater evidence');
  const acceptanceName = 'Run one installed Windows Workspace and Native acceptance suite';
  const acceptanceAt = workflow.indexOf('- name: ' + acceptanceName);
  assert.ok(packageAt >= 0 && packageAt < updaterAt && updaterAt < receiptAt);
  assert.ok(receiptAt < acceptanceAt);
  const installed = workflowStep(workflow, acceptanceName);
  assert.ok(installed.includes("$env:MEMOFLOW_T3_SMOKE = '1'"));
  assert.match(installed, /MEMOFLOW_PACKAGED_EXECUTABLE = \$report\.installedExecutable/u);
  assert.match(installed, /MEMOFLOW_QA_EXPECTED_EXE_SHA256 = \$report\.installedExecutableSha256/u);
  assert.match(installed, /MEMOFLOW_QA_EXPECTED_VERSION = \$report\.expectedVersion/u);
  const specs = ['workspace-ipc.spec.mts', 'packaged-runtime/provider-layout-window.spec.ts'];
  for (const spec of specs) {
    assert.ok(installed.includes('e2e/' + spec), 'missing installed test: ' + spec);
  }
  assert.doesNotMatch(installed, /live-dsh-operator\.spec|native-codex-account-operator\.spec/u);
  assert.match(
    workflow,
    /Get-FileHash -LiteralPath \$report\.installedExecutable -Algorithm SHA256/u,
  );
  assert.match(workflow, /desktop-workspace-ipc-windows/u);
  const installerProof = workflowStep(workflow, 'Verify retained unsigned Windows QA installer');
  assert.match(installerProof, /report\.candidate\.installerSha256/u);
  assert.match(installerProof, /Get-FileHash -LiteralPath \$installer -Algorithm SHA256/u);
  const qaBinary = workflowStep(workflow, 'Upload exact unsigned Windows operator QA installer');
  assert.match(qaBinary, /desktop-unsigned-windows-operator-qa/u);
  assert.match(qaBinary, /update-e2e-fixtures\/candidate\/\*Setup\.exe/u);
  assert.match(qaBinary, /retention-days: 7/u);
  assert.ok(
    workflow.indexOf('- name: Run one installed Windows Workspace and Native acceptance suite') <
      workflow.indexOf('- name: Upload exact unsigned Windows operator QA installer'),
  );

  for (const spec of specs) {
    const source = await readRepoFile('apps/desktop/e2e/' + spec);
    assert.match(source, /verifyInstalledNativeBinary/u);
    assert.match(source, /MEMOFLOW_PACKAGED_EXECUTABLE/u);
    assert.match(source, /MEMOFLOW_QA_EXPECTED_EXE_SHA256/u);
    assert.match(source, /MEMOFLOW_QA_EXPECTED_VERSION/u);
  }
});

test('Linux release uses actual AppImage plus installed Debian proofs and gates N to N+1 alongside Windows', async () => {
  const [release, workflow, runner, keyring] = await Promise.all([
    readRepoFile('.github/workflows/release-assets.yml'),
    readRepoFile('.github/workflows/desktop-update-e2e.yml'),
    readRepoFile('apps/desktop/scripts/run-linux-appimage-update-e2e.mjs'),
    readRepoFile('apps/desktop/scripts/run-linux-packaged-smoke-with-keyring.sh'),
  ]);
  const resolve = workflowStep(release, 'Resolve packaged Desktop executable');
  assert.match(resolve, /dist-package\/\*\.AppImage/u);
  assert.match(resolve, /test "\$\{#appimages\[@\]\}" -eq 1/u);
  assert.match(resolve, /realpath "\$\{appimages\[0\]\}"/u);
  assert.match(resolve, /chmod \+x "\$executable"/u);
  const smoke = workflowStep(release, 'Run packaged Desktop runtime smoke');
  assert.match(smoke, /MEMOFLOW_PACKAGED_EXECUTABLE:.*packaged-executable.outputs.path/u);
  assert.match(smoke, /APPIMAGE_EXTRACT_AND_RUN=1/u);
  assert.match(
    workflowStep(release, 'Run installed Linux Debian runtime smoke'),
    /\/opt\/MemoFlow\/memoflow/u,
  );
  const receipt = workflowStep(release, 'Write Desktop platform receipt');
  assert.match(receipt, /runtime_executable_kind/u);
  assert.match(receipt, /runner.os == 'Linux' && 'packaged-appimage'/u);
  assert.doesNotMatch(
    receipt,
    /runtime_executable_kind[^\n]*\n(?:\s*[^\n]+\n)*?\s*\n\s*"\$\{\{ runner\.os == 'Linux'/u,
  );
  assert.match(release, /name: Desktop Installed Update Gate/u);
  assert.match(workflow, /windows-installed-update:/u);
  assert.match(workflow, /linux-appimage-update:[\s\S]*runs-on: ubuntu-latest/u);
  const linux = workflow.slice(workflow.indexOf('  linux-appimage-update:'));
  assert.match(linux, /--linux', 'AppImage', '--x64'/u);
  assert.match(linux, /writeFile\(packagePath.*version/u);
  assert.match(linux, /finally[\s\S]*writeFile\(packagePath, originalText\)/u);
  assert.match(linux, /latest-linux.yml/u);
  assert.match(linux, /images.length !== 1/u);
  assert.match(linux, /APPIMAGE_EXTRACT_AND_RUN: '1'/u);
  assert.match(linux, /PYTHON: \$\{\{ env\.pythonLocation \}\}\/python/u);
  assert.match(linux, /npm_config_python: \$\{\{ env\.pythonLocation \}\}\/python/u);
  assert.match(linux, /timeout-minutes: 7/u);
  assert.match(linux, /if: always\(\)/u);
  assert.match(linux, /desktop-update-installed-e2e-linux-appimage/u);
  assert.match(keyring, /run-linux-appimage-update-e2e.mjs/u);
  assert.match(runner, /createServer/u);
  assert.match(runner, /server.listen\(0, '127.0.0.1'/u);
  assert.match(runner, /MemoFlow.AppImage/u);
  assert.match(runner, /delete env.APPIMAGE/u);
  assert.match(runner, /MEMOFLOW_DESKTOP_UPDATE_E2E: '1'/u);
  assert.match(runner, /CI: 'true'/u);
  assert.match(runner, /deadline = Date.now\(\) \+ timeoutSeconds/u);
  assert.match(runner, /installedSha256 !== candidateSha256/u);
  assert.match(runner, /receipt still exists after candidate verification/u);
  assert.match(runner, /failure-diagnostics.json/u);
  assert.match(runner, /server.closeAllConnections\(\)/u);
  assert.match(release, /uses: \.\/\.github\/workflows\/desktop-update-e2e.yml/u);
});

test('all China registry delivery lanes share transient-only ACR login retry', async () => {
  const workflows = await Promise.all([
    readRepoFile('.github/workflows/publish-images.yml'),
    readRepoFile('.github/workflows/deploy-production.yml'),
    readRepoFile('.github/workflows/mirror-runtime-images.yml'),
  ]);

  for (const workflow of workflows) {
    const acrBlocks = [...workflow.matchAll(/- name: Login to ACR[\s\S]*?(?=\n\s+- name:)/gmu)].map(
      (match) => match[0],
    );
    assert.ok(acrBlocks.length > 0);
    for (const block of acrBlocks) {
      assert.match(block, /uses: \.\/\.github\/actions\/docker-registry-login-retry/u);
      assert.doesNotMatch(block, /docker\/login-action/u);
    }
  }
});

test('registry digest lookup never hashes a failed response or treats an unknown failure as a missing tag', async () => {
  const workflow = await readRepoFile('.github/workflows/mirror-runtime-images.yml');
  const source = workflow
    .match(/          manifest_digest\(\) \{[\s\S]*?\n          \}/u)[0]
    .split('\n')
    .map((line) => line.slice(10))
    .join('\n');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'memoflow-registry-digest-'));
  try {
    await writeFile(
      path.join(directory, 'skopeo'),
      '#!/bin/sh\nprintf "%s" "$FAKE_BODY"\nprintf "%s" "$FAKE_ERROR" >&2\nexit "$FAKE_STATUS"\n',
      { mode: 0o755 },
    );
    const inspect = (body, status, error = '') =>
      spawnSync(
        'bash',
        [
          '-c',
          'set -euo pipefail\n' + source + '\nmanifest_digest example.test/runtime:immutable true',
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: directory + path.delimiter + process.env.PATH,
            AUTH_FILE: '/dev/null',
            FAKE_BODY: body,
            FAKE_STATUS: String(status),
            FAKE_ERROR: error,
          },
        },
      );
    const missing = inspect('', 1, 'reading manifest immutable: manifest unknown');
    assert.equal(missing.stdout, '', 'missing tags must not emit the hash of empty input');
    assert.equal(missing.status, 0);
    const denied = inspect('partial response', 1, 'unauthorized: authentication required');
    assert.equal(denied.stdout, '', 'failed partial responses must not emit a digest');
    assert.notEqual(denied.status, 0, 'authentication/network failures must abort before any copy');
    assert.match(denied.stderr, /unauthorized/u);
    const bytes = '{"schemaVersion":2}\n';
    const valid = inspect(bytes, 0);
    assert.equal(valid.status, 0);
    assert.equal(
      valid.stdout.trim(),
      'sha256:' + createHash('sha256').update(bytes).digest('hex'),
      'hash the exact original bytes, including a terminal newline',
    );
    const empty = inspect('', 0);
    assert.equal(empty.stdout, '');
    assert.notEqual(empty.status, 0, 'an empty successful response is invalid');
    assert.doesNotMatch(workflow, /existing="\$\(manifest_digest[^\n]*\|\| true/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test(
  'Windows NSIS handoff waits for the installer before draining the delayed application',
  {
    skip: process.platform !== 'win32',
  },
  async () => {
    const source = await readRepoFile('apps/desktop/scripts/run-windows-update-e2e.ps1');
    const start = source.indexOf('function Get-MemoFlowUpdateInstallers');
    const end = source.indexOf('function Get-E2EStatus', start);
    assert.ok(start >= 0 && end > start);
    const directory = await mkdtemp(path.join(os.tmpdir(), 'memoflow-nsis-handoff-test-'));
    try {
      const scriptPath = path.join(directory, 'handoff.ps1');
      await writeFile(
        scriptPath,
        String.raw`
$ErrorActionPreference = 'Stop'
${source.slice(start, end)}
$script:tick = 0
$script:drained = $false
function Get-CimInstance {
  [CmdletBinding()] param([string]$ClassName)
  if ($script:tick -lt 3) {
    [pscustomobject]@{Name='installer.exe';ExecutablePath=(Join-Path $env:LOCALAPPDATA '@memoflowdesktop-updater\installer.exe');CommandLine='installer.exe /S --updated'}
  }
}
function Get-Process {
  [CmdletBinding()] param([string]$Name)
  if ($script:tick -eq 3 -and -not $script:drained) {
    $p = New-Object psobject
    $p | Add-Member ScriptMethod Kill {param($tree) $script:drained=$true}
    $p
  }
}
function Start-Sleep {
  param([int]$Seconds)
  $script:tick += 1
  if ($script:tick -gt 15) { throw 'The drain did not become quiescent' }
}
$settled = Stop-And-Drain-MemoFlowProcesses -Deadline ([DateTime]::UtcNow.AddSeconds(60))
if (-not $settled) { throw 'The settled handoff was reported as unsettled' }
if (-not $script:drained -or $script:tick -lt 5) { throw 'Late installer launch was not drained' }

# An expired deadline is a reported failure, never a second competing timeout.
$expired = Stop-And-Drain-MemoFlowProcesses -Deadline ([DateTime]::UtcNow.AddSeconds(-1))
if ($expired -ne $false) { throw 'An expired deadline did not report an unsettled handoff' }

# A different updater is not part of this test process tree.
function Get-CimInstance {
  [CmdletBinding()] param([string]$ClassName)
  [pscustomobject]@{Name='installer.exe';ExecutablePath='C:\OtherProduct\installer.exe';CommandLine='installer.exe /S'}
}
if (@(Get-MemoFlowUpdateInstallers).Count -ne 0) { throw 'Unrelated installer was included' }

# A denied process snapshot is not evidence of a quiet handoff.
function Get-CimInstance {
  [CmdletBinding()] param([string]$ClassName)
  throw 'CIM denied'
}
$rejected = $false
try { Stop-And-Drain-MemoFlowProcesses -Deadline ([DateTime]::UtcNow.AddSeconds(60)) }
catch { $rejected = $_.Exception.Message -eq 'CIM denied' }
if (-not $rejected) { throw 'Unavailable process snapshot did not fail closed' }
Write-Output 'LATE_NSIS_HANDOFF=PASS'
`,
      );
      const result = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-File', scriptPath],
        {
          encoding: 'utf8',
          timeout: 15000,
        },
      );
      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.match(result.stdout, /LATE_NSIS_HANDOFF=PASS/u);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test('Windows NSIS update gate owns a single deadline and records the handoff installer', async () => {
  const source = await readRepoFile('apps/desktop/scripts/run-windows-update-e2e.ps1');
  const drainStart = source.indexOf('function Stop-And-Drain-MemoFlowProcesses');
  const drainEnd = source.indexOf('function Get-E2EStatus', drainStart);
  assert.ok(drainStart >= 0 && drainEnd > drainStart);
  const drain = source.slice(drainStart, drainEnd);

  // The drain must not own a deadline: a nested timeout used to expire before
  // the silent NSIS update could finish replacing the whole application.
  assert.doesNotMatch(drain, /TimeoutSeconds/u);
  assert.doesNotMatch(drain, /throw "MemoFlow installer\/app processes did not settle/u);
  assert.match(drain, /\[DateTime\]\$Deadline/u);
  assert.match(drain, /return \$true/u);
  assert.match(drain, /return \$false/u);

  // The update phase hands its own deadline to the drain, and a reported
  // failure always becomes one explicit failure exit with diagnostics.
  assert.match(
    source,
    /if \(-not \(Stop-And-Drain-MemoFlowProcesses -Deadline \$handoffDeadline\)\) \{/u,
  );
  assert.match(
    source,
    /\$handoffDeadline = \$deadline\.AddSeconds\(-\$controlledVerificationSeconds\)/u,
  );
  assert.doesNotMatch(source, /Stop-And-Drain-MemoFlowProcesses -TimeoutSeconds/u);
  assert.doesNotMatch(source, /did not settle within/u);
  assert.match(source, /NSIS handoff did not settle before the Desktop Update E2E deadline/u);
  assert.match(source, /-StatusPath \$statusPath/u);
  assert.match(source, /handoffInstallers/u);
  assert.match(source, /lastStatus/u);
});

test('optional Android Nightly APK lane is non-blocking, secret-gated and promoted immutably', async () => {
  const [workflow, gradle] = await Promise.all([
    readRepoFile('.github/workflows/release-publish.yml'),
    readRepoFile('apps/mobile-capacitor/android/app/build.gradle'),
  ]);
  const mobileStart = workflow.indexOf('  mobile-android:');
  const finalizeStart = workflow.indexOf('  finalize:');
  assert.ok(mobileStart >= 0 && finalizeStart > mobileStart);
  const mobileJob = workflow.slice(mobileStart, finalizeStart);
  const finalizeJob = workflow.slice(finalizeStart);

  // Non-blocking: missing signing secrets or Android failures must never hold up desktop/server releases.
  assert.match(mobileJob, /continue-on-error:\s*true/u);
  assert.match(
    mobileJob,
    /Skipping Android Nightly APK because required secret\(s\) are not configured/u,
  );
  for (const secret of [
    'ANDROID_RELEASE_KEYSTORE_BASE64',
    'ANDROID_RELEASE_KEYSTORE_PASSWORD',
    'ANDROID_RELEASE_KEY_ALIAS',
    'ANDROID_RELEASE_KEY_PASSWORD',
  ]) {
    assert.ok(mobileJob.includes(`secrets.${secret}`), `missing secret check for ${secret}`);
  }
  assert.match(
    workflowStep(workflow, 'Build, verify and upload signed Android Nightly APK'),
    /GH_TOKEN: \$\{\{ secrets\.RELEASE_PLEASE_TOKEN \}\}/u,
  );
  assert.match(
    workflowStep(workflow, 'Promote immutable Android APK from selected Nightly'),
    /GH_TOKEN: \$\{\{ secrets\.RELEASE_PLEASE_TOKEN \}\}/u,
  );
  assert.match(mobileJob, /apksigner" verify/u);
  assert.match(mobileJob, /webContentsDebuggingEnabled!==false/u);
  assert.match(mobileJob, /Clean up temporary Android signing keystore/u);
  assert.match(mobileJob, /sha256sum -c/u);
  assert.match(finalizeJob, /needs:\s*\[[^\]]*mobile-android[^\]]*\]/u);
  assert.match(finalizeJob, /needs\.mobile-android\.result != 'cancelled'/u);

  // Gradle honors CI-supplied monotonic version metadata and falls back to variables.gradle locally.
  assert.match(gradle, /MEMOFLOW_ANDROID_VERSION_CODE/u);
  assert.match(gradle, /MEMOFLOW_ANDROID_VERSION_NAME/u);
});

test('Stable promotion has repository context without a checkout or a signing environment', async () => {
  const { jobs } = YAML.parse(await readRepoFile('.github/workflows/release-publish.yml'));
  const promotion = jobs['promote-android'];
  assert.equal(promotion?.if, "needs.resolve.outputs.channel == 'stable'");
  assert.equal(promotion['continue-on-error'], true);
  assert.equal(promotion.steps.length, 1);
  const [step] = promotion.steps;
  assert.equal(step.env.GH_REPO, '${{ github.repository }}');
  assert.doesNotMatch(JSON.stringify(promotion), /KEYSTORE|setup-java|setup-node/u);
  assert.match(step.run, /SOURCE_NIGHTLY#v/u);
  assert.match(step.run, /sha256sum -c/u);
  assert.ok(jobs.finalize.needs.includes('promote-android'));
  assert.match(jobs.finalize.if, /needs\.promote-android\.result != 'cancelled'/u);
  assert.equal(jobs['mobile-android'].if, "needs.resolve.outputs.channel == 'nightly'");
});

test('desktop packages runtime externals and only target native prebuilds', async () => {
  const { getStaticJSONValue, parseJSON } = await import('jsonc-eslint-parser');
  const { getNodeModuleFileMatcher, getMainFileMatchers } =
    await import('app-builder-lib/out/fileMatcher.js');
  const { doMergeConfigs } = await import('app-builder-lib/out/util/config/config.js');
  const { AppFileWalker } = await import('app-builder-lib/out/util/AppFileWalker.js');
  const config = doMergeConfigs([
    getStaticJSONValue(
      parseJSON(await readRepoFile('apps/desktop/electron-builder.json5'), { jsonSyntax: 'JSON5' }),
    ),
  ]);
  const app = path.resolve('apps/desktop');
  const out = path.join(app, 'dist-package');
  const info = {
    projectDir: app,
    buildResourcesDir: 'build',
    config,
    debugLogger: { isEnabled: false },
  };
  const expand = (pattern) => pattern.replaceAll('${arch}', 'x64');
  const matchers = getMainFileMatchers(app, out, expand, config.win, { info }, out, false);
  // Platform-specific excludes must never cause an implicit **/* app include.
  for (const entry of matchers.filter((item) => item.from === app)) {
    const walker = new AppFileWalker(entry, info);
    assert.equal(
      walker.filter(path.join(app, 'dist-developer/win-unpacked/app.exe'), {
        isDirectory: () => false,
      }),
      false,
    );
  }
  const matcher = getNodeModuleFileMatcher(app, out, expand, config.win, info).createFilter();
  const ships = (file) =>
    matcher(file, {
      moduleFullFilePath: 'node_modules/' + file,
      isDirectory: () => false,
    });
  for (const file of [
    'better-sqlite3/prebuilds/win32-x64.node',
    'argon2/prebuilds/win32-x64/argon2.glibc.node',
    'argon2/build/Release/argon2.node',
    '@prisma/client/runtime/query_compiler_fast_bg.postgresql.wasm-base64.js',
    '@powersync/node/LICENSE',
    'better-sqlite3/deps/sqlite3/LICENSE',
    'better-sqlite3/lib/binding.js',
    'better-sqlite3/build/Release/better_sqlite3.node',
    'argon2/prebuilds/linux-x64/THIRD-PARTY-NOTICES.txt',
    'cytoscape-fcose/src/index.ts',
    'other/demo/map.png',
    'maplibre-gl/dist/maplibre-gl.js',
    'other/compiler.wasm',
  ])
    assert.ok(ships(file), file);
  for (const file of [
    'better-sqlite3/prebuilds/linux-x64.node',
    'better-sqlite3/deps/sqlite3/sqlite3.c',
    'argon2/prebuilds/win32-arm64/argon2.node',
    '@prisma/client/runtime/query_compiler_fast_bg.mysql.wasm-base64.js',
    '@memoflow/database/src/generated/prisma/index.js',
    'date-fns/index.js.map',
    'date-fns/index.d.cts',
    'date-fns/index.d.ts',
    'date-fns/index.d.mts',
    'nested/node_modules/cytoscape-fcose/demo/layout.gif',
    'better-sqlite3/build/Release/better_sqlite3.pdb',
    'nested/node_modules/better-sqlite3/prebuilds/win32-arm64.node',
  ])
    assert.ok(!ships(file), file);
  for (const [options, system] of [
    [config.mac, 'darwin'],
    [config.linux, 'linux'],
  ]) {
    const filter = getNodeModuleFileMatcher(app, out, expand, options, info).createFilter();
    for (const target of [
      'win32-x64',
      'linux-x64',
      'linuxmusl-x64',
      'darwin-x64',
      'darwin-arm64',
      'linux-arm64',
    ]) {
      for (const file of [
        `better-sqlite3/prebuilds/${target}.node`,
        `argon2/prebuilds/${target}/argon2.node`,
      ]) {
        const expected =
          target === system + '-x64' ||
          (system === 'linux' && target === 'linuxmusl-x64' && file.startsWith('better-sqlite3'));
        assert.equal(
          filter(file, { moduleFullFilePath: 'node_modules/' + file, isDirectory: () => false }),
          expected,
          file,
        );
      }
    }
  }
});

test('T3 staging selects terminal helpers for the target, not the build host', async (context) => {
  const { Arch } = await import('app-builder-lib');
  const copy = context.mock.method(fs, 'cpSync', () => {});
  const { default: stage } = await import(
    new URL('../../../apps/desktop/scripts/copy-t3-dependencies.cjs', import.meta.url)
  );
  stage({ appOutDir: 'out', electronPlatformName: 'win32', arch: Arch.arm64 });
  const [source, , { filter }] = copy.mock.calls[0].arguments;
  const prebuilds = path.join(source, 'node-pty/prebuilds');
  assert.ok(filter(path.join(prebuilds, 'win32-arm64')));
  assert.ok(!filter(path.join(prebuilds, 'win32-x64/conpty/OpenConsole.exe')));
  assert.ok(!filter(path.join(prebuilds, 'darwin-arm64/pty.node')));
  assert.ok(filter(path.join(prebuilds, 'win32-x64/conpty/LICENSE.txt')));
  assert.ok(
    !filter(path.join(source, 'nested/node_modules/node-pty/prebuilds/linux-x64/spawn-helper')),
  );
  assert.ok(!filter(path.join(source, 'nested/index.d.mts')));
  assert.ok(!filter(path.join(source, 'nested/index.js.map')));
  for (const file of ['conpty.node', 'conpty/conpty.dll', 'conpty/OpenConsole.exe']) {
    assert.ok(filter(path.join(prebuilds, 'win32-arm64', file)));
  }
  assert.ok(!filter(path.join(prebuilds, 'win32-arm64/conpty.pdb')));
  assert.ok(filter(path.join(source, 'node-pty/LICENSE')));
  stage({
    appOutDir: 'out',
    electronPlatformName: 'darwin',
    arch: Arch.universal,
    packager: { appInfo: { productFilename: 'MemoFlow' } },
  });
  const universal = copy.mock.calls[1].arguments[2].filter;
  for (const cpu of ['x64', 'arm64']) {
    assert.ok(universal(path.join(prebuilds, 'darwin-' + cpu, 'spawn-helper')));
  }
  assert.ok(!universal(path.join(prebuilds, 'linux-x64', 'spawn-helper')));
});

test('T3 dependency preparation retains runtime assets until target selection', async () => {
  const { includeDependency } = await import(
    new URL('../../runtime/t3/package-files.cjs', import.meta.url)
  );
  for (const file of [
    'index.js.map',
    'types.d.ts',
    'types.d.cts',
    'types.d.mts',
    'debug.pdb',
    'cytoscape-fcose/demo/layout.gif',
  ]) {
    assert.ok(!includeDependency(path.normalize(file)), file);
  }
  for (const file of [
    'node-pty/lib/utils.js',
    'node-pty/prebuilds/linux-x64/pty.node',
    'node-pty/prebuilds/win32-arm64/conpty/conpty.dll',
    'pkg/src/map.ts',
    'pkg/map.wasm',
    'pkg/NOTICE',
    'pkg/third-party-licenses/LICENSE.txt',
  ]) {
    assert.ok(includeDependency(path.normalize(file)), file);
  }
});
