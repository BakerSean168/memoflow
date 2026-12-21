import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, parse } from 'node:path';

const [action, workspace, name, ...extra] = process.argv.slice(2);
if (
  !['install', 'update', 'disable'].includes(action) ||
  !workspace ||
  !isAbsolute(workspace) ||
  !['memoflow-note-research', 'memoflow-goal-review'].includes(name) ||
  extra.length
) {
  throw new Error(
    'Usage: node skills/manage.mjs install|update|disable /absolute/project memoflow-note-research|memoflow-goal-review',
  );
}
let dir = realpathSync(workspace);
if (dir === parse(dir).root || dir === realpathSync(homedir()))
  throw new Error('Choose a project directory');
for (const part of ['.claude', 'skills', name]) {
  dir = join(dir, part);
  const existing = lstatSync(dir, { throwIfNoEntry: false });
  if (!existing && action === 'install') mkdirSync(dir);
  else if (!existing?.isDirectory() || (part === name && action === 'install')) {
    throw new Error('Missing, linked or conflicting skill directory: ' + dir);
  }
}
const file = join(dir, 'SKILL.md');
const receipt = join(dir, '.memoflow-sha256');
const digest = (body) => createHash('sha256').update(body).digest('hex');
if (action !== 'install') {
  if (
    !lstatSync(file).isFile() ||
    !lstatSync(receipt).isFile() ||
    digest(readFileSync(file)) !== readFileSync(receipt, 'utf8')
  ) {
    throw new Error('Unmanaged or locally changed skill. Preserve your edits before continuing.');
  }
}
if (action === 'disable') {
  unlinkSync(file);
  unlinkSync(receipt);
  try {
    rmdirSync(dir);
  } catch (error) {
    if (error.code !== 'ENOTEMPTY') throw error;
  }
} else {
  const body = readFileSync(join(import.meta.dirname, name, 'SKILL.md'));
  // Publish the complete entrypoint last so native scans never see a partial file.
  for (const [path, data] of [
    [receipt, digest(body)],
    [file, body],
  ]) {
    const temp = join(dir, randomUUID());
    writeFileSync(temp, data, { flag: 'wx' });
    renameSync(temp, path);
  }
}
