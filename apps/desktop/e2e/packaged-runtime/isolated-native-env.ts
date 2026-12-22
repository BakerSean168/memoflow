import fs from 'node:fs';
import path from 'node:path';

/**
 * A fresh MemoFlow Profile is not enough to isolate BYOA providers: their CLIs
 * may otherwise discover the developer's actual authentication/session Home.
 * This test-only environment is shared by packaged Electron acceptance cases.
 */
export function createIsolatedNativeAgentEnvironment(runtimeRoot: string): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    // XAUTHORITY is the path of the X display authorization cookie, not a
    // provider credential. `xvfb-run -f` points it at the Xvfb cookie while
    // HOME is rewritten below, so dropping it leaves Electron unable to reach
    // the X server ("Missing X server"). Keep the match exact: every other
    // `*AUTH*` variable is still treated as a credential and stripped.
    if (name === 'XAUTHORITY') {
      sanitized[name] = value;
      continue;
    }
    if (
      /(?:TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|API[_-]?KEY)/i.test(name) ||
      (/^(?:OPENAI|ANTHROPIC|KUNYOU|WINDHUB|DEEPSEEK|ZAI|GLM|DSH|GEMINI|GOOGLE|AGY)_/i.test(name) &&
        /(?:BASE_URL|ENDPOINT|API_BASE)/i.test(name))
    ) {
      continue;
    }
    sanitized[name] = value;
  }

  for (const [name, subdir] of Object.entries({
    CODEX_HOME: 'codex',
    CLAUDE_CONFIG_DIR: 'claude',
    PI_CODING_AGENT_DIR: 'pi',
    DSH_HOME: 'dsh',
    GEMINI_HOME: 'antigravity',
  })) {
    const home = path.join(runtimeRoot, 'native-agents', subdir);
    fs.mkdirSync(home, { recursive: true });
    sanitized[name] = home;
  }

  // T3 also discovers configuration outside provider-specific homes.
  sanitized.HOME = runtimeRoot;
  sanitized.USERPROFILE = runtimeRoot;
  if (process.platform === 'win32') {
    // Electron resolves Windows known folders relative to USERPROFILE before app startup.
    for (const folder of ['Roaming', 'Local'])
      fs.mkdirSync(path.join(runtimeRoot, 'AppData', folder), { recursive: true });
  }
  for (const name of [
    'APPDATA',
    'LOCALAPPDATA',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_CACHE_HOME',
  ]) {
    const dir = path.join(runtimeRoot, name);
    fs.mkdirSync(dir, { recursive: true });
    sanitized[name] = dir;
  }
  return sanitized;
}
