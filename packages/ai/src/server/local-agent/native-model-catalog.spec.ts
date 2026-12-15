import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createLocalAgentSqlite } from '../../testing/local-agent-sqlite';
import { LocalAgentRepository } from '../infrastructure/adapters/powersync/local-agent.repository';
import { LocalAgentRuntime } from './local-agent-runtime';
import { nativeIdentity, nativeModelVisibilityContext } from './native-identity';
import type { NativeAgentEvent } from './native-events';

it.each(['executable', 'account'] as const)(
  'does not publish or reuse stale models after a %s replacement during discovery',
  async (changed) => {
    const root = await mkdtemp(join(tmpdir(), 'mf-catalog-fence-'));
    const db = createLocalAgentSqlite();
    const store = new LocalAgentRepository(db);
    const binary = join(root, process.platform === 'win32' ? 'fake.exe' : 'fake');
    let started!: () => void;
    let resume!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const released = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let hold = false;
    let sequence = 0;
    const runtime = new LocalAgentRuntime({
      store,
      cwd: root,
      createDriver: (connection) => ({
        async probe() {
          const identity = await nativeIdentity(connection.driver, connection.homePath);
          const model = connection.name + '-' + ++sequence;
          if (hold && connection.name === 'fixture-a') {
            started();
            await released;
          }
          return {
            status: 'ready' as const,
            models: [{ id: model, name: model }],
            modelVisibilityContext: nativeModelVisibilityContext(connection, identity),
          };
        },
        async *run(): AsyncGenerator<NativeAgentEvent> {
          throw Error('Discovery must not run a turn');
        },
        respond: () => false,
        cancel() {
          resume();
        },
        async close() {},
      }),
    });
    try {
      await writeFile(binary, 'initial fake executable', { mode: 0o700 });
      const make = async (suffix: string) => {
        const homePath = join(root, suffix);
        await mkdir(homePath);
        await writeFile(
          join(homePath, 'auth.json'),
          JSON.stringify({ tokens: { account_id: suffix } }),
        );
        return store.createConnection('owner', {
          driver: 'codex',
          name: 'fixture-' + suffix,
          executablePath: binary,
          homePath,
          enabled: true,
          writeScopes: [],
        });
      };
      const a = await make('a');
      const b = await make('b');
      const beforeA = await runtime.probeConnection('owner', a.id);
      const beforeB = await runtime.probeConnection('owner', b.id);
      expect(beforeA).toMatchObject({ status: 'ready', models: [{ id: 'fixture-a-1' }] });
      expect(beforeB).toMatchObject({ status: 'ready', models: [{ id: 'fixture-b-2' }] });
      hold = true;
      const pending = runtime.probeConnection('owner', a.id);
      void pending.catch(() => undefined);
      await entered;
      if (changed === 'executable')
        await writeFile(binary, 'replacement fake executable with new size');
      else
        await writeFile(
          join(a.homePath!, 'auth.json'),
          JSON.stringify({ tokens: { account_id: 'rotated' } }),
        );
      // Only account change is specific to a single Home. A shared binary change invalidates both.
      expect(await runtime.cachedCatalogConnection('owner', a.id)).toBeNull();
      if (changed === 'account')
        expect(await runtime.cachedCatalogConnection('owner', b.id)).toEqual(beforeB);
      else expect(await runtime.cachedCatalogConnection('owner', b.id)).toBeNull();
      hold = false;
      resume();
      const outdated = await pending;
      expect(outdated.status).not.toBe('ready');
      expect(outdated).not.toHaveProperty('models');
      const fresh = await runtime.probeConnection('owner', a.id);
      expect(fresh.status).toBe('ready');
      expect(fresh).not.toMatchObject({ models: [{ id: 'fixture-a-3' }] });
    } finally {
      resume();
      await runtime.dispose();
      db.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
