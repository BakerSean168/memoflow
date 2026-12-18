import {
  LOCAL_AGENT_DEFAULT_EXECUTABLES,
  LocalAgentConnectionInputSchema,
  LocalAgentCustomModelImportSchema,
  supportsCustomModels,
  readCustomModelEntries,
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

// T3 saves sparse form drafts, but a settings round trip may also include
// decoded defaults. Accept only inert values, never silently drop a launch option.
function supportedConfig(
  driver: 'codex' | 'claude' | 'pi' | 'opencode',
  config: unknown,
): config is Record<string, unknown> {
  const fields = ['binaryPath', 'homePath', 'enabled', 'customModels'];
  if (driver !== 'opencode') fields.push('launchArgs');
  if (driver === 'codex') fields.push('setupMode', 'shadowHomePath');
  if (driver === 'claude') fields.push('autoCompactWindow', 'idleCompaction');
  if (driver === 'opencode') fields.push('serverUrl', 'serverPassword');
  if (!only(config, fields)) return false;
  const empty = (key: string) => config[key] === undefined || config[key] === '';
  return (
    (config.enabled === undefined || typeof config.enabled === 'boolean') &&
    (config.customModels === undefined ||
      (Array.isArray(config.customModels) &&
        (config.customModels.length === 0 ||
          (supportsCustomModels(driver) &&
            LocalAgentCustomModelImportSchema.safeParse(config.customModels).success)))) &&
    (config.setupMode === undefined || config.setupMode === 'existing') &&
    (config.idleCompaction === undefined || config.idleCompaction === 'default') &&
    ['launchArgs', 'shadowHomePath', 'autoCompactWindow', 'serverUrl', 'serverPassword'].every(
      empty,
    )
  );
}

// An import is only a draft. Check its syntax against this desktop, never probe
// a pasted location, expand environment variables or infer a different host.
function localImportPath(value: unknown, executable: boolean): boolean {
  if (value === undefined || value === '') return true;
  if (typeof value !== 'string' || value !== value.trim() || /[\0\r\n\t]|\s-/u.test(value))
    return false;
  if (executable && /^[\p{L}\p{N}_][\p{L}\p{N}_.+-]*$/u.test(value)) return true;
  const windows = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent);
  const absolute = windows
    ? /^[a-z]:[\\/]/iu.test(value) && !/%[^%]+%/u.test(value)
    : /^\/(?!\/)/u.test(value) && !value.includes('\\');
  if (!absolute) return false;
  const path = windows ? value.slice(2) : value;
  return !/[:"|<>$]/u.test(path) && !path.split(/[\\/]/u).includes('..');
}

export function parseAgentImport(text: string) {
  if (text.length > 16384) return 'importInvalid';
  let entry: unknown;
  try {
    entry = JSON.parse(text);
  } catch {
    return 'importInvalid';
  }
  if (!only(entry, ['driver', 'enabled', 'displayName', 'accentColor', 'usageAccess', 'config']))
    return 'importFields';
  const driver = entry.driver === 'claudeAgent' ? 'claude' : entry.driver;
  if (driver !== 'codex' && driver !== 'claude' && driver !== 'pi' && driver !== 'opencode')
    return 'importDriver';
  const config = entry.config === undefined ? {} : entry.config;
  if (
    !supportedConfig(driver, config) ||
    (entry.usageAccess !== undefined &&
      entry.usageAccess !== 'allowed' &&
      entry.usageAccess !== 'denied') ||
    (entry.enabled !== undefined && typeof entry.enabled !== 'boolean')
  )
    return 'importFields';
  if (!localImportPath(config.binaryPath, true) || !localImportPath(config.homePath, false))
    return 'importInvalid';
  const names = { codex: 'Codex', claude: 'Claude Code', pi: 'Pi', opencode: 'OpenCode' };
  const customModels = readCustomModelEntries(config.customModels).map(({ slug, name }) => ({
    slug,
    name,
  }));
  const parsed = LocalAgentConnectionInputSchema.safeParse({
    ...(customModels.length ? { customModels } : {}),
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
