import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { referencePlugin } from './reference-overlay.mjs';
import { t3WebBridge } from './t3-web-bridge.mjs';

const web = path.resolve(import.meta.dirname, '../../../vendor/t3code/apps/web');
test('bridge does not patch unrelated files and rejects incompatible upstream edits', () => {
  const plugin = t3WebBridge(web, () => 'source');
  const id = (file) => path.join(web, 'src', file).replaceAll('\\', '/');
  assert.equal(plugin.load(id('env.ts')), undefined);
  assert.throws(() => plugin.load(id('localApi.ts')), /bridge drift/);
});

test(
  'pinned T3 call sites opt in individually, compose with references, and preserve Web detection',
  { skip: !existsSync(path.join(web, 'src/env.ts')) },
  () => {
    const references = referencePlugin(web);
    const plugin = t3WebBridge(web, (id) => references.load(id) ?? readFileSync(id, 'utf8'));
    function load(file) {
      const id = path.join(web, 'src', file).replaceAll('\\', '/');
      const result = plugin.load(id);
      const windowsResult = t3WebBridge(web, (target) =>
        (references.load(target) ?? readFileSync(target, 'utf8')).replaceAll('\n', '\r\n'),
      ).load(id.replaceAll('/', '\\'));
      assert.equal(windowsResult, result);
      return result;
    }
    assert.equal(load('env.ts'), undefined);
    for (const file of [
      'localApi.ts',
      'connection/storage.ts',
      'connection/platform.ts',
      'environments/primary/auth.ts',
      'components/CommandPalette.tsx',
      'components/chat/ChatComposer.tsx',
      'components/settings/ProjectSettingsPanel.tsx',
      'components/settings/ThemeImportDialog.tsx',
      'threadNotifications.ts',
      'useNativeFileDrag.ts',
    ])
      assert.match(load(file), /window\.memoFlowT3/);
    assert.match(load('environments/primary/auth.ts'), /memoFlowT3\.refreshSession/);
    assert.match(load('components/chat/ChatComposer.tsx'), /window\.memoFlowReferences/);
  },
);
