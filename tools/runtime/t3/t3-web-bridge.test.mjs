import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { t3WebBridge } from './t3-web-bridge.mjs';

const web = path.resolve(import.meta.dirname, '../../../vendor/t3code/apps/web');
test('bridge does not patch unrelated files and rejects incompatible upstream edits', () => {
  const plugin = t3WebBridge(web);
  const id = (file) => path.join(web, 'src', file).replaceAll('\\', '/');
  assert.equal(plugin.transform('source', id('env.ts')), undefined);
  assert.throws(() => plugin.transform('source', id('localApi.ts')), /bridge drift/);
});

test(
  'pinned T3 call sites opt in individually and preserve Web detection',
  { skip: !existsSync(path.join(web, 'src/env.ts')) },
  () => {
    const plugin = t3WebBridge(web);
    function transform(file) {
      const id = path.join(web, 'src', file).replaceAll('\\', '/');
      const source = readFileSync(id, 'utf8').replaceAll('\r\n', '\n');
      const result = plugin.transform(source, id);
      assert.equal(
        plugin.transform(source.replaceAll('\n', '\r\n'), id.replaceAll('/', '\\')),
        result,
      );
      return result;
    }
    assert.equal(transform('env.ts'), undefined);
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
      assert.match(transform(file), /window\.memoFlowT3/);
    assert.match(transform('environments/primary/auth.ts'), /memoFlowT3\.refreshSession/);
  },
);
