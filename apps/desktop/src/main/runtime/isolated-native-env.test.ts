import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createIsolatedNativeAgentEnvironment } from '../../../e2e/packaged-runtime/isolated-native-env';

const baselineEnv = { ...process.env };

function restoreEnvironment(): void {
  for (const name of Object.keys(process.env)) {
    if (!(name in baselineEnv)) delete process.env[name];
  }
  for (const [name, value] of Object.entries(baselineEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

function createRuntimeRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memoflow-isolated-native-env-'));
}

function removeRuntimeRoot(runtimeRoot: string): void {
  fs.rmSync(runtimeRoot, { recursive: true, force: true, maxRetries: 5 });
}

afterEach(restoreEnvironment);

describe('createIsolatedNativeAgentEnvironment', () => {
  it('passes XAUTHORITY through with the Xvfb cookie path intact', () => {
    const runtimeRoot = createRuntimeRoot();
    const authority = path.join(runtimeRoot, 'xvfb', '.Xauthority');
    process.env.XAUTHORITY = authority;
    try {
      const env = createIsolatedNativeAgentEnvironment(runtimeRoot);
      expect(env.XAUTHORITY).toBe(authority);
    } finally {
      removeRuntimeRoot(runtimeRoot);
    }
  });

  it('still strips every other AUTH-shaped credential, including near-misses', () => {
    const runtimeRoot = createRuntimeRoot();
    process.env.XAUTHORITY = '/tmp/memoflow-xvfb-cookie';
    process.env.DEPLOY_AUTH_HEADER = 'bearer secret';
    process.env.SSH_AUTH_SOCK = '/tmp/memoflow-agent.sock';
    process.env.XAUTHORITY_BACKUP = '/tmp/memoflow-authority-backup';
    process.env.MY_XAUTHORITY = '/tmp/memoflow-not-the-real-authority';
    process.env.OPENAI_API_KEY = 'sk-memoflow-test';
    try {
      const env = createIsolatedNativeAgentEnvironment(runtimeRoot);
      expect(env.XAUTHORITY).toBe('/tmp/memoflow-xvfb-cookie');
      for (const name of [
        'DEPLOY_AUTH_HEADER',
        'SSH_AUTH_SOCK',
        'XAUTHORITY_BACKUP',
        'MY_XAUTHORITY',
        'OPENAI_API_KEY',
      ]) {
        expect(env[name], name).toBeUndefined();
      }
    } finally {
      removeRuntimeRoot(runtimeRoot);
    }
  });

  it('rewrites HOME and USERPROFILE to the runtime root', () => {
    const runtimeRoot = createRuntimeRoot();
    process.env.HOME = '/home/memoflow-original-user';
    process.env.USERPROFILE = 'C:\\Users\\memoflow-original-user';
    try {
      const env = createIsolatedNativeAgentEnvironment(runtimeRoot);
      expect(env.HOME).toBe(runtimeRoot);
      expect(env.USERPROFILE).toBe(runtimeRoot);
      expect(env.CODEX_HOME).toBe(path.join(runtimeRoot, 'native-agents', 'codex'));
      expect(fs.statSync(env.CODEX_HOME!).isDirectory()).toBe(true);
    } finally {
      removeRuntimeRoot(runtimeRoot);
    }
  });
});
