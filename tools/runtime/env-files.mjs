import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

/** Read optional Compose and workstation overlays without changing the caller's environment. */
export function readEnvFileMap(path) {
  return new Map(existsSync(path) ? Object.entries(parseEnv(readFileSync(path, 'utf8'))) : []);
}
