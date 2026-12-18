import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { LocalAgentConnection, LocalAgentDriver } from '@memoflow/ai-contracts';
import { LocalAgentError } from '../../shared/local-agent-error';
import { wslHostFile } from './native-wsl';

const record = z.record(z.string(), z.unknown());
const files: Record<LocalAgentDriver, readonly string[]> = {
  codex: ['config.toml', 'auth.json'],
  claude: ['settings.json', '.credentials.json'],
  pi: ['models.json', 'auth.json'],
  // Hash only the ACP profile's locally owned configuration. Never persist it.
  dsh: ['cordis.patch.yml', 'profiles/acp/cordis.yml', 'profiles/acp/cordis.patch.yml'],
  antigravity: [],
  // Generic ACP Agents own their credentials; the connection home partition is
  // the identity boundary until a provider-specific identity file is verified.
  gemini: [],
  opencode: [],
  goose: [],
  // A user-added ACP Agent owns its own credentials and may store them anywhere;
  // its `homePath` partition is the only identity boundary MemoFlow can verify.
  'custom-acp': [],
};
async function boundedRead(path: string): Promise<string | null> {
  try {
    const file = await open(path, 'r');
    try {
      const buffer = Buffer.alloc(1_048_577);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const result = await file.read(buffer, bytesRead, buffer.length - bytesRead);
        if (result.bytesRead === 0) break;
        bytesRead += result.bytesRead;
      }
      if (bytesRead > 1_048_576) throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await file.close();
    }
  } catch (error) {
    if (z.object({ code: z.literal('ENOENT') }).safeParse(error).success) return null;
    throw error;
  }
}
function authenticationIdentity(driver: LocalAgentDriver, text: string, account: unknown) {
  let value: Record<string, unknown>;
  try {
    value = record.parse(JSON.parse(text));
  } catch {
    throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
  }
  if (driver === 'codex') {
    const tokens = record.safeParse(value.tokens).data;
    if (typeof tokens?.account_id === 'string') {
      value.tokens = { account_id: tokens.account_id };
      delete value.last_refresh;
    }
  } else if (
    driver === 'claude' &&
    z.object({ email: z.string().min(1) }).safeParse(account).success
  ) {
    const oauth = record.safeParse(value.claudeAiOauth).data;
    if (oauth) {
      const {
        accessToken: _access,
        refreshToken: _refresh,
        expiresAt: _expiry,
        ...identity
      } = oauth;
      value.claudeAiOauth = identity;
    }
  } else if (driver === 'pi') {
    for (const [provider, credential] of Object.entries(value)) {
      const oauth = record.safeParse(credential).data;
      if (oauth?.type === 'oauth' && typeof oauth.accountId === 'string') {
        const { access: _access, refresh: _refresh, expires: _expiry, ...identity } = oauth;
        value[provider] = identity;
      }
    }
  }
  return JSON.stringify(value);
}

/** Resolve the native home exactly like identity hashing does, without reading it. */
export function nativeHome(driver: LocalAgentDriver, home?: string): string {
  return (
    home ??
    (driver === 'codex'
      ? (process.env.CODEX_HOME ?? join(homedir(), '.codex'))
      : driver === 'claude'
        ? (process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'))
        : driver === 'antigravity'
          ? (process.env.GEMINI_HOME ?? join(homedir(), '.gemini'))
          : driver === 'dsh'
            ? (process.env.DSH_HOME ?? join(homedir(), '.dsh'))
            : driver === 'gemini'
              ? (process.env.GEMINI_CLI_HOME ?? join(homedir(), '.gemini'))
              : driver === 'opencode'
                ? (process.env.OPENCODE_HOME ?? join(homedir(), '.local', 'share', 'opencode'))
                : driver === 'goose'
                  ? (process.env.GOOSE_HOME ?? join(homedir(), '.goose'))
                  : driver === 'custom-acp'
                    ? (process.env.MEMOFLOW_ACP_HOME ?? join(homedir(), '.memoflow-acp'))
                    : (process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent')))
  );
}

/** Only the digest crosses into local binding storage; credentials remain in native homes. */
export async function nativeIdentity(
  driver: LocalAgentDriver,
  home?: string,
  account: unknown = null,
  wslDistribution?: string,
) {
  const directory =
    wslDistribution && home ? wslHostFile(wslDistribution, home) : nativeHome(driver, home);
  const hash = createHash('sha256').update(JSON.stringify([driver, directory, account]));
  if (driver === 'antigravity') {
    // The official Agent rewrites the cache during authentication. File timestamps
    // are not account identity. Hash only the stable authorization identity and
    // native auth configuration, never expose/cache the credential itself.
    for (const name of ['settings.json', 'acp_token.json']) {
      const text = await boundedRead(join(directory, 'antigravity-acp', name));
      if (!text) {
        hash.update(JSON.stringify([name, null]));
        continue;
      }
      let identity: unknown;
      try {
        const value: unknown = JSON.parse(text);
        identity =
          name === 'acp_token.json'
            ? z
                .object({
                  client_id: z.string().min(1).max(4096),
                  refresh_token: z.string().min(1).max(16384),
                })
                .parse(value)
            : z
                .object({
                  auth: z.object({ type: z.string().max(80) }).optional(),
                  gcp: z
                    .object({
                      project: z.string().max(512).optional(),
                      location: z.string().max(512).optional(),
                    })
                    .optional(),
                })
                .parse(value);
      } catch {
        throw new LocalAgentError('LOCAL_AGENT_LOGIN_REQUIRED');
      }
      hash.update(JSON.stringify([name, identity]));
    }
    return hash.digest('hex');
  }
  for (const name of files[driver]) {
    const value = await boundedRead(join(directory, name));
    hash.update(
      JSON.stringify([
        name,
        value && (name === 'auth.json' || name === '.credentials.json')
          ? authenticationIdentity(driver, value, account)
          : value,
      ]),
    );
  }
  if (wslDistribution) return hash.digest('hex');
  for (const name of driver === 'claude'
    ? ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL']
    : driver === 'dsh'
      ? ['DSH_HOME']
      : driver === 'gemini'
        ? ['GEMINI_CLI_HOME']
        : driver === 'opencode'
          ? ['OPENCODE_HOME']
          : driver === 'goose'
            ? ['GOOSE_HOME']
            : driver === 'custom-acp'
              ? ['MEMOFLOW_ACP_HOME']
              : ['OPENAI_API_KEY', 'OPENAI_BASE_URL'])
    hash.update(JSON.stringify([name, process.env[name] ?? null]));
  return hash.digest('hex');
}

/** Preference partition for a protocol-verified account; not a credential or permission.
 * Keep the native identity digest private and bind the public digest to the exact executable/configuration.
 */
export function nativeModelVisibilityContext(
  connection: LocalAgentConnection,
  verifiedAccountFingerprint: string,
): string {
  return (
    'mvc1:' +
    createHash('sha256')
      .update(
        JSON.stringify([
          'memoflow:native-model-visibility:v1',
          connection.driver,
          connection.executablePath,
          connection.homePath ?? null,
          ...(connection.wslDistribution ? ['wsl', connection.wslDistribution] : []),
          verifiedAccountFingerprint,
        ]),
      )
      .digest('hex')
  );
}
