import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'dotenv';
import { expand } from 'dotenv-expand';

const workspaceRoot = resolve(import.meta.dirname, '../../../../../..');

/** Load scripts and the server identically. Explicit process values, including empty strings, win. */
export function loadWorkspaceEnv(
  nodeEnv = process.env.NODE_ENV || 'development',
  root = workspaceRoot,
): void {
  const files = [`.env.${nodeEnv}.local`];
  // A developer's local database must not become the default test database.
  if (nodeEnv === 'test') files.push('tools/runtime/env/test.env');
  files.push('.env.local', '.env');
  if (nodeEnv === 'development') files.push('tools/runtime/env/development.env');

  for (const file of files) {
    const path = resolve(root, file);
    if (!existsSync(path)) continue;
    // Exclude explicit values (including empty strings) before expansion.
    const parsed = parse(readFileSync(path));
    for (const key of Object.keys(parsed)) {
      if (process.env[key] !== undefined) delete parsed[key];
    }
    expand({ parsed });
  }
}
