import test from 'node:test';
import assert from 'node:assert/strict';
import { appendReferences, readReferences, references } from './reference-message.mjs';
import { referencePlugin, referenceOverlay } from './reference-overlay.mjs';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { transformSync } from 'esbuild';

const goal = { kind: 'goal', id: 'g-1', name: '完成产品发布 [@abc] <x>', source: 'tab' };
const note = { kind: 'note', id: 'n-1', name: '笔记', source: 'search' };
test('pins only selected metadata and round trips Chinese names safely', () => {
  const selected = references([{ ...goal, body: 'private' }, goal, note]);
  assert.deepEqual(selected, [goal, note]);
  const message = appendReferences('这个目标', selected, [goal, { ...note, source: 'tab' }]);
  assert.doesNotMatch(message, /private|@abc|<x>/);
  assert.deepEqual(readReferences(message), selected);
  assert.equal(appendReferences('这个目标', [], null), '这个目标');
  for (const invalid of [null, [], [note, goal], [goal], [goal, { ...note, name: 'changed' }]])
    assert.equal(appendReferences('这个目标', selected, invalid), null);
});
const web = resolve(process.env.T3_CHECKOUT ?? 'vendor/t3code', 'apps/web');
test(
  'pinned T3 web modules resolve through the build plugin and compile',
  { skip: !existsSync(web) },
  () => {
    const plugin = referencePlugin(web);
    assert.throws(() => plugin.generateBundle(), /not loaded/);
    const files = referenceOverlay(web);
    for (const [file, code] of files) {
      assert.equal(plugin.load(file.replaceAll('\\', '/')), code);
      transformSync(code, { loader: file.endsWith('x') ? 'tsx' : 'ts', jsx: 'automatic' });
    }
    plugin.generateBundle();
    const chat = resolve(web, 'src/components/chat/ChatComposer.tsx').replaceAll('\\', '/');
    assert.match(plugin.load(plugin.resolveId('../../references.jsx', chat)), /ContextChipAction/);
  },
);

test(
  'native draft partialization, hydration and clearing preserve only the owning selection',
  { skip: !existsSync(web) },
  async () => {
    const code = referenceOverlay(web).get(resolve(web, 'src/composerDraftStore.ts'));
    const functions = [
      'createEmptyThreadDraft',
      'composerDraftContent',
      'shouldRemoveDraft',
      'partializeComposerDraftStoreState',
      'toHydratedThreadDraft',
    ]
      .map((name) => {
        const start = code.indexOf('function ' + name + '(');
        assert.ok(start >= 0);
        return code.slice(start, code.indexOf('\n}\n', start) + 2);
      })
      .join('\n');
    const empty = [...new Set(functions.match(/\bEMPTY_\w+/g))]
      .map((name) => 'const ' + name + '=[];')
      .join('\n');
    const fixture =
      empty +
      '\n' +
      functions +
      '\n' +
      'const compactModelSelectionByProvider=x=>x, compactStickyOptionsByModel=x=>x, normalizeProviderInstanceId=x=>x, hydrateImagesFromPersisted=x=>x, ensureInlineContextReferences=x=>x, reviewCommentContextReference=x=>x, previewAnnotationContextReference=x=>x, threadContextReference=x=>x, environmentContextReference=x=>x, fileContextReference=x=>x;\n' +
      'export { createEmptyThreadDraft,composerDraftContent,shouldRemoveDraft,partializeComposerDraftStoreState,toHydratedThreadDraft };';
    const js = transformSync(fixture, { loader: 'ts', format: 'esm' }).code;
    const native = await import(
      'data:text/javascript,' +
        encodeURIComponent(
          'import {references} from "' +
            new URL('./reference-message.mjs', import.meta.url).href +
            '";\n' +
            js,
        )
    );
    const draft = { ...native.createEmptyThreadDraft(), businessRefs: [goal] };
    const saved = native.partializeComposerDraftStoreState({
      draftsByThreadKey: { one: draft, two: native.createEmptyThreadDraft() },
      sendingDraftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    });
    assert.deepEqual(Object.keys(saved.draftsByThreadKey), ['one']);
    const loaded = native.toHydratedThreadDraft(
      JSON.parse(JSON.stringify(saved.draftsByThreadKey.one)),
    );
    assert.deepEqual(loaded.businessRefs, [goal]);
    assert.equal(native.shouldRemoveDraft(loaded), false);
    assert.equal(
      native.shouldRemoveDraft({
        ...loaded,
        ...native.composerDraftContent(native.createEmptyThreadDraft()),
      }),
      true,
    );
  },
);

test(
  'new thread handler navigates before awaiting active business references and guards stale drafts',
  { skip: !existsSync(web) },
  async () => {
    const code = referenceOverlay(web).get(resolve(web, 'src/hooks/useHandleNewThread.ts'));
    assert.doesNotMatch(code, /!window\.memoFlowReferences\s*&&\s*latestActiveDraftThread/);
    assert.doesNotMatch(code, /emptyStoredDraftThread\s*&&\s*!window\.memoFlowReferences/);

    const start = code.indexOf('interface NewThreadWorkspaceOptions');
    const end = code.indexOf('\nexport function resolveDefaultProjectRef(');
    assert.ok(start >= 0 && end > start);
    const slice = code.slice(start, end);
    const js = transformSync(slice, { loader: 'ts', format: 'esm' }).code;
    const harness = `
      let nextId = 0;
      const newDraftId = () => 'draft-' + (++nextId);
      const newThreadId = () => 'thread-' + nextId;
      const useRouter = () => null;
      const resolveThreadRouteTarget = (p) => p?.draftId ? { kind: 'draft', draftId: p.draftId } : p?.threadId ? { kind: 'server', threadRef: p } : null;
      const readProjects = () => [];
      const selectProjectGroupingSettings = () => ({});
      const getClientSettings = () => ({});
      const appAtomRegistry = { get: () => new Map() };
      const environmentServerConfigsAtom = {};
      const environmentSummaries = { connectedEnvironmentIdsAtom: {} };
      const DEFAULT_SERVER_SETTINGS = {};
      const hasPendingKeys = () => false;
      const composerDraftHasUserContent = (d) => Boolean(d?.prompt?.trim() || d?.businessRefs?.length);
      const readThreadShell = () => null;
      const readThreadShells = () => [];
      const readUnloadedThreadCount = () => 0;
      const markPromotedDraftThreadByRef = () => {};
      const draftModelSelectionApplies = () => false;
      const hasExplicitComposerModelSelection = () => false;
      const resolveNewThreadModelSelection = () => ({ fallback: false, selection: null });
      const resolveProjectDefaultProviderModelSelection = () => null;
      const resolveNewThreadModelSelectionOverride = () => null;
      const resolveProjectSettings = () => ({ settings: { defaultRuntimeMode: 'full-access', defaultThreadEnvMode: 'local', newWorktreesStartFromOrigin: false } });
      const resolveNewThreadEnvMode = () => 'local';
      const resolveNewDraftStartFromOrigin = () => false;
      const deriveLogicalProjectKeyFromSettings = () => 'proj';
      const scopedProjectKey = (r) => r.environmentId + ':' + r.projectId;
      const scopeThreadRef = (e, t) => ({ environmentId: e, threadId: t });
      const threadHasStarted = () => false;
      const readT3ProjectFile = async () => null;
      const peekT3ProjectFile = () => null;
      const trackPendingWorkspaceDefault = () => {};
      const storeState = globalThis.__t3TestStore;
      const useComposerDraftStore = { getState: () => storeState };
      const window = globalThis.__t3TestWindow;
      ${js}
    `;
    const drafts = new Map();
    const sessions = new Map();
    const logical = new Map();
    const events = [];
    let routeParams = {};
    const hasDraftContent = (d) => Boolean(d?.prompt?.trim() || d?.businessRefs?.length);
    globalThis.__t3TestStore = {
      stickyActiveProvider: null,
      getComposerDraft: (id) => drafts.get(id) ?? null,
      getDraftSessionByLogicalProjectKey: (key) => {
        const id = logical.get(key);
        return id ? (sessions.get(id) ?? null) : null;
      },
      getDraftSession: (id) => sessions.get(id) ?? null,
      getDraftThread: () => null,
      applyStickyState: () => {},
      setDraftThreadContext: () => {},
      setLogicalProjectDraftThreadId: (key, _ref, id, opts) => {
        const prev = logical.get(key);
        if (prev && prev !== id && !hasDraftContent(drafts.get(prev))) {
          sessions.delete(prev);
          drafts.delete(prev);
          events.push('delete:' + prev);
        }
        logical.set(key, id);
        sessions.set(id, { draftId: id, ...opts, logicalProjectKey: key, promotedTo: null });
        events.push('create:' + id);
      },
      setModelSelection: () => {},
      setPrompt: (id, prompt) => drafts.set(id, { ...(drafts.get(id) ?? {}), prompt }),
      setBusinessRefs: (id, businessRefs) => {
        drafts.set(id, { ...(drafts.get(id) ?? {}), businessRefs });
        events.push('refs:' + id + ':' + businessRefs.length);
      },
    };
    let resolveActive;
    globalThis.__t3TestWindow = {
      memoFlowReferences: () => {
        events.push('ipc:active');
        return new Promise((r) => {
          resolveActive = r;
        });
      },
    };
    const { createNewThreadHandler } = await import(
      'data:text/javascript,' + encodeURIComponent(harness)
    );
    const router = {
      state: {
        get matches() {
          return [{ params: routeParams }];
        },
      },
      async navigate({ params }) {
        events.push('navigate:' + params.draftId);
        routeParams = params;
      },
    };
    const handleNewThread = createNewThreadHandler(router);
    const projectRef = { environmentId: 'env-1', projectId: 'proj-1' };

    // 1. Seed initial empty draft: navigate must run before IPC resolves.
    const first = handleNewThread(projectRef, { replace: true });
    await Promise.resolve();
    assert.deepEqual(events, ['create:draft-1', 'navigate:draft-1', 'ipc:active']);
    resolveActive([goal]);
    assert.deepEqual(await first, { draftId: 'draft-1', threadId: 'thread-1' });
    assert.deepEqual(drafts.get('draft-1')?.businessRefs, [goal]);

    // 2. With businessRefs on draft-1, clicking New Thread creates draft-2 and navigates before IPC.
    events.length = 0;
    const second = handleNewThread(projectRef);
    await Promise.resolve();
    assert.deepEqual(events, ['create:draft-2', 'navigate:draft-2', 'ipc:active']);
    // Simulate user navigating away before active IPC settles: stale draft must not be mutated.
    routeParams = { environmentId: 'env-1', threadId: 'existing-thread' };
    resolveActive([note]);
    assert.deepEqual(await second, { draftId: 'draft-2', threadId: 'thread-2' });
    assert.equal(drafts.get('draft-2')?.businessRefs, undefined);

    // 3. Reusing an already-empty open draft keeps it without deleting and attaches active refs.
    events.length = 0;
    routeParams = { draftId: 'draft-2' };
    const third = handleNewThread(projectRef);
    await Promise.resolve();
    assert.deepEqual(events, ['create:draft-2', 'ipc:active']);
    resolveActive([note]);
    assert.deepEqual(await third, { draftId: 'draft-2', threadId: 'thread-2' });
    assert.deepEqual(drafts.get('draft-2')?.businessRefs, [note]);

    // 4. Switching from an empty open draft on another project/group navigates before IPC even if old draft is replaced.
    events.length = 0;
    const fourth = handleNewThread(projectRef, { group: { id: 'g-1', name: 'Group' } });
    await Promise.resolve();
    assert.deepEqual(events, ['create:draft-3', 'navigate:draft-3', 'ipc:active']);
    resolveActive([goal]);
    assert.deepEqual(await fourth, { draftId: 'draft-3', threadId: 'thread-3' });
    assert.deepEqual(drafts.get('draft-3')?.businessRefs, [goal]);

    delete globalThis.__t3TestStore;
    delete globalThis.__t3TestWindow;
  },
);
