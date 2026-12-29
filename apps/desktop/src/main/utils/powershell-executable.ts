import fs from 'node:fs';
import path from 'node:path';

const MIN_PWSH_MAJOR = 7;

export interface WindowsPowerShellLookupOptions {
  env?: NodeJS.ProcessEnv;
  existsSync?: (candidate: string) => boolean;
  readdirSync?: (directory: string) => string[];
  readFileSync?: (file: string) => string;
}

type JoinPath = (...parts: string[]) => string;

type ExistsSync = (candidate: string) => boolean;

function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key];
  return value && value.trim().length > 0 ? value : undefined;
}

function readDirSafe(readdirSync: (directory: string) => string[], directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
}

function uniquePaths(paths: Array<string | undefined>): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const candidate of paths) {
    if (!candidate) continue;
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(candidate);
  }
  return result;
}

function firstExisting(candidates: string[], existsSync: ExistsSync): string | null {
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function pwshStandardCandidates(
  programFilesRoots: string[],
  joinPath: JoinPath,
  readdirSync: (directory: string) => string[],
): string[] {
  const candidates: string[] = [];
  for (const programFiles of programFilesRoots) {
    const base = joinPath(programFiles, 'PowerShell');
    const installedMajors = readDirSafe(readdirSync, base)
      .map((name) => ({
        name,
        major: /^\d+$/u.test(name) ? Number(name) : Number.NaN,
      }))
      .filter(({ major }) => Number.isInteger(major) && major >= MIN_PWSH_MAJOR)
      .sort((left, right) => right.major - left.major || left.name.localeCompare(right.name));
    for (const { name } of installedMajors) {
      candidates.push(joinPath(base, name, 'pwsh.exe'));
    }
  }
  return candidates;
}

export function resolveWindowsPowerShellExecutable(
  options: WindowsPowerShellLookupOptions = {},
): string | null {
  const env = options.env ?? process.env;
  const existsSync = options.existsSync ?? fs.existsSync;
  const readdirSync = options.readdirSync ?? ((directory: string) => fs.readdirSync(directory));
  const joinPath: JoinPath = path.win32.join;

  const programFilesRoots = uniquePaths([
    envValue(env, 'ProgramFiles'),
    envValue(env, 'ProgramFiles(x86)'),
  ]);
  const pwshCandidates = pwshStandardCandidates(programFilesRoots, joinPath, readdirSync);

  const userProfile = envValue(env, 'USERPROFILE');
  const localAppData =
    envValue(env, 'LOCALAPPDATA') ??
    (userProfile ? joinPath(userProfile, 'AppData', 'Local') : undefined);
  if (localAppData) {
    pwshCandidates.push(joinPath(localAppData, 'Microsoft', 'WindowsApps', 'pwsh.exe'));
  }

  const scoopRoots = uniquePaths([
    envValue(env, 'SCOOP'),
    userProfile ? joinPath(userProfile, 'scoop') : undefined,
  ]);
  for (const scoopRoot of scoopRoots) {
    pwshCandidates.push(joinPath(scoopRoot, 'shims', 'pwsh.exe'));
  }

  const pwsh = firstExisting(uniquePaths(pwshCandidates), existsSync);
  if (pwsh) return pwsh;

  const systemDrive = envValue(env, 'SystemDrive');
  const systemRoot =
    envValue(env, 'SystemRoot') ??
    envValue(env, 'WINDIR') ??
    (systemDrive ? joinPath(systemDrive, 'Windows') : undefined);
  if (!systemRoot) return null;

  return firstExisting(
    [
      joinPath(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      joinPath(systemRoot, 'Sysnative', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ],
    existsSync,
  );
}

function decodeMountPath(value: string): string {
  return value.replace(/\\([0-7]{3})/gu, (_match, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

function wslWindowsRoots(
  readFileSync: (file: string) => string,
  readdirSync: (directory: string) => string[],
): string[] {
  const roots: string[] = [];
  let mounts = '';
  try {
    mounts = readFileSync('/proc/mounts');
  } catch {
    mounts = '';
  }

  for (const line of mounts.split(/\r?\n/u)) {
    const fields = line.trim().split(/\s+/u);
    if (fields.length < 4) continue;
    const mountPoint = decodeMountPath(fields[1]);
    const fsType = fields[2];
    const mountOptions = fields[3];
    if (fsType === 'drvfs' || (fsType === '9p' && mountOptions.includes('aname=drvfs'))) {
      roots.push(mountPoint);
    }
  }

  if (roots.length === 0) {
    for (const entry of readDirSafe(readdirSync, '/mnt')) {
      roots.push(path.posix.join('/mnt', entry));
    }
  }

  return uniquePaths(roots);
}

export function resolveWslWindowsPowerShellExecutable(
  options: WindowsPowerShellLookupOptions = {},
): string | null {
  const existsSync = options.existsSync ?? fs.existsSync;
  const readdirSync = options.readdirSync ?? ((directory: string) => fs.readdirSync(directory));
  const readFileSync = options.readFileSync ?? ((file: string) => fs.readFileSync(file, 'utf8'));
  const joinPath: JoinPath = path.posix.join;

  const roots = wslWindowsRoots(readFileSync, readdirSync);
  const standardCandidates: string[] = [];
  const windowsAppsCandidates: string[] = [];
  const scoopCandidates: string[] = [];
  const legacyCandidates: string[] = [];

  for (const root of roots) {
    standardCandidates.push(
      ...pwshStandardCandidates(
        [joinPath(root, 'Program Files'), joinPath(root, 'Program Files (x86)')],
        joinPath,
        readdirSync,
      ),
    );

    const users = readDirSafe(readdirSync, joinPath(root, 'Users')).sort();
    for (const user of users) {
      const userDirectory = joinPath(root, 'Users', user);
      windowsAppsCandidates.push(
        joinPath(userDirectory, 'AppData', 'Local', 'Microsoft', 'WindowsApps', 'pwsh.exe'),
      );
      scoopCandidates.push(joinPath(userDirectory, 'scoop', 'shims', 'pwsh.exe'));
    }

    legacyCandidates.push(
      joinPath(root, 'Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      joinPath(root, 'Windows', 'Sysnative', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    );
  }

  return (
    firstExisting(
      uniquePaths([...standardCandidates, ...windowsAppsCandidates, ...scoopCandidates]),
      existsSync,
    ) ?? firstExisting(uniquePaths(legacyCandidates), existsSync)
  );
}
