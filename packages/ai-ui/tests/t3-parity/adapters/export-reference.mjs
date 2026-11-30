import { writeFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
const upstream = resolve(process.argv[2] ?? '/home/baker/projects/t3code');
const output = resolve(process.argv[3] ?? 'packages/ai/src/server/local-agent/__fixtures__');
const sha = '59c38681cac474c9e627559c501ee8d7d59e6ed5';
if (execFileSync('git', ['rev-parse', 'HEAD'], { cwd: upstream, encoding: 'utf8' }).trim() !== sha)
  throw Error('Wrong upstream SHA');
const relative = 'apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.test.ts';
const source = execFileSync('git', ['show', `${sha}:${relative}`], {
  cwd: upstream,
  encoding: 'utf8',
});
const marker =
  '        assert.deepEqual(\n          [...latest.values()].map((item) => item.text),';
if (!source.includes(marker)) throw Error('Upstream export anchor changed');
mkdirSync(output, { recursive: true });
// These are the public summary texts in the original test. Never export content-stream parts.
const injection = `        const isPublicSummary = item => JSON.parse(decodeURIComponent(item.id.split("native-item:")[1]))[2] === "summary";
        writeFileSync(${JSON.stringify(output)} + "/reasoning-" + terminalStatus + ".json", JSON.stringify({ upstreamSha: ${JSON.stringify(sha)}, items: [...latest.values()].filter(item => isPublicSummary(item)).map(item => ({ id: item.id, ordinal: item.ordinal, text: item.text, status: item.status, streaming: item.streaming, runId: item.runId, providerTurnId: item.providerTurnId })) }, null, 2) + "\\n");
`;
const temporary = resolve(
  upstream,
  'apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.parity-export.test.ts',
);
try {
  writeFileSync(
    temporary,
    'import { writeFileSync } from "node:fs";\n' + source.replace(marker, injection + marker),
  );
  const result = spawnSync(
    'pnpm',
    [
      'exec',
      'vp',
      'test',
      'run',
      'src/orchestration-v2/Adapters/CodexAdapterV2.parity-export.test.ts',
      '-t',
      'retains Codex reasoning parts when the turn is',
      '--maxWorkers=1',
    ],
    { cwd: resolve(upstream, 'apps/server'), stdio: 'inherit' },
  );
  if (result.status !== 0) process.exitCode = result.status ?? 1;
} finally {
  unlinkSync(temporary);
}

// Capture original projection inputs and outputs, leaving assertions unchanged.
const logicPath = 'apps/web/src/components/chat/MessagesTimeline.logic.test.ts';
let logic = execFileSync('git', ['show', `${sha}:${logicPath}`], {
  cwd: upstream,
  encoding: 'utf8',
});
logic = logic.replace(
  '  deriveMessagesTimelineRows,',
  '  deriveMessagesTimelineRows as originalDeriveMessagesTimelineRows,',
);
const logicOutput = resolve('packages/ai-ui/tests/t3-parity/expected');
mkdirSync(logicOutput, { recursive: true });
logic += `
const captures = new Map<string, unknown[]>();
function deriveMessagesTimelineRows(input: Parameters<typeof originalDeriveMessagesTimelineRows>[0]) {
  const rows = originalDeriveMessagesTimelineRows(input);
  const name = expect.getState().currentTestName!;
  const file = name.replace(/[^a-zA-Z0-9]+/g, '-').slice(-140);
  const cases = captures.get(name) ?? []; captures.set(name, cases); cases.push({name, input, rows});
  writeFileSync(${JSON.stringify(logicOutput)} + '/' + file + '.json', JSON.stringify(cases, (_key, value) => value instanceof Set ? { $set: [...value] } : value, 2) + '\\n');
  return rows;
}
`;
const logicTemporary = resolve(
  upstream,
  'apps/web/src/components/chat/MessagesTimeline.parity-export.test.ts',
);
try {
  writeFileSync(logicTemporary, 'import { writeFileSync } from "node:fs";\n' + logic);
  const result = spawnSync(
    'pnpm',
    [
      'exec',
      'vp',
      'test',
      'run',
      '--project',
      'unit',
      'src/components/chat/MessagesTimeline.parity-export.test.ts',
      '-t',
      'folds settled-turn commentary|folds the first assistant message|carries the latest thought|splits a settled turn',
      '--maxWorkers=1',
    ],
    { cwd: resolve(upstream, 'apps/web'), stdio: 'inherit' },
  );
  if (result.status !== 0) process.exitCode = result.status ?? 1;
} finally {
  unlinkSync(logicTemporary);
}
