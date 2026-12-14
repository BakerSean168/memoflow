import {
  LOCAL_AGENT_DEFAULT_EXECUTABLES,
  LocalAgentConnectionInputSchema,
} from '@memoflow/ai-contracts';

// Only the shared, non-secret subset of a single T3 ProviderInstanceConfig.
// Never spread an untrusted config into a registry command.
function only(value: unknown, keys: string[]): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}

export function parseAgentImport(text: string) {
  if (text.length > 16384) return 'importInvalid';
  let entry: unknown;
  try {
    entry = JSON.parse(text);
  } catch {
    return 'importInvalid';
  }
  if (!only(entry, ['driver', 'enabled', 'displayName', 'accentColor', 'config']))
    return 'importFields';
  const driver = entry.driver === 'claudeAgent' ? 'claude' : entry.driver;
  if (driver !== 'codex' && driver !== 'claude' && driver !== 'pi' && driver !== 'opencode')
    return 'importDriver';
  const config = entry.config === undefined ? {} : entry.config;
  if (
    !only(config, ['binaryPath', 'homePath', 'setupMode']) ||
    (config.setupMode !== undefined && (driver !== 'codex' || config.setupMode !== 'existing')) ||
    (entry.enabled !== undefined && typeof entry.enabled !== 'boolean')
  )
    return 'importFields';
  const names = { codex: 'Codex', claude: 'Claude Code', pi: 'Pi', opencode: 'OpenCode' };
  const parsed = LocalAgentConnectionInputSchema.safeParse({
    driver,
    name: entry.displayName === undefined ? names[driver] : entry.displayName,
    accentColor: entry.accentColor,
    executablePath:
      config.binaryPath === undefined || config.binaryPath === ''
        ? LOCAL_AGENT_DEFAULT_EXECUTABLES[driver]
        : config.binaryPath,
    homePath: config.homePath === '' ? undefined : config.homePath,
    enabled: false,
    writeScopes: [],
  });
  return parsed.success ? parsed.data : 'importInvalid';
}
