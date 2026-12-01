#!/usr/bin/env node

const fs = require('fs');
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const frames = fs
  .readFileSync(
    '/home/baker/.t3/worktrees/memoflow/memoflow-resident-dev-2/packages/ai/src/server/local-agent/__fixtures__/t3-reasoning-completed.ndjson',
    'utf8',
  )
  .trim()
  .split('\n')
  .map(JSON.parse)
  .filter((entry) => entry.type === 'emit_inbound')
  .map((entry) => entry.frame);
const threadId =
  frames.find((f) => f.method === 'turn/started')?.params.threadId ??
  '0190aaaa-0000-7000-8000-000000000001';
const turnId =
  frames.find((f) => f.method === 'turn/started')?.params.turn.id ??
  '0190aaaa-0000-7000-8000-000000000101';
let initialized = false;
require('readline')
  .createInterface({ input: process.stdin })
  .on('line', async (line) => {
    const frame = JSON.parse(line);
    const reply = (result) => send({ id: frame.id, result });
    if (frame.method === 'initialize') {
      initialized = true;
      reply({ userAgent: 'test' });
    } else if (frame.method === 'initialized') {
    } else if (!initialized) process.exit(9);
    else if (frame.method === 'account/read')
      reply({
        account: { type: 'chatgpt', email: 'fixture@example.test', planType: 'team' },
        requiresOpenaiAuth: true,
      });
    else if (frame.method === 'model/list')
      reply({ data: [{ id: 'model', model: 'model', displayName: 'Fixture' }], nextCursor: null });
    else if (frame.method === 'thread/start' || frame.method === 'thread/resume')
      reply({ thread: { id: threadId } });
    else if (frame.method === 'turn/start') {
      reply({ turn: { id: turnId } });
      for (const item of frames) {
        if (item.id !== undefined && ('result' in item || 'error' in item)) continue;
        await new Promise((r) => setTimeout(r, 650));
        send(item);
      }
    }
  });
