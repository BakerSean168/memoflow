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
