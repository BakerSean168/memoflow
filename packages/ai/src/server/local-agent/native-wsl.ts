import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import {
  isWslAgentDriver,
  LocalAgentWslDistributionSchema,
  type LocalAgentConnection,
} from '@memoflow/ai-contracts';
import { promisify } from 'node:util';
import { LocalAgentError } from '../../shared/local-agent-error';

const run = promisify(execFile);

// The Windows child owns the protocol pipes. EOF must also end the Linux
// process, even if the Agent itself ignores EOF. The script is constant: all
// paths, environment assignments and Agent arguments are positional values.
export const WSL_SUPERVISOR = `set -u
umask 077
dir=$(mktemp -d) || exit 1
agent=
pump=
cleanup() {
  trap - EXIT
  if [ -n "$pump" ]; then kill "$pump" 2>/dev/null || :; fi
  if [ -n "$agent" ]; then
    kill -TERM -- "-$agent" 2>/dev/null || :
    sleep 0.1
    kill -KILL -- "-$agent" 2>/dev/null || :
  fi
  rm -rf -- "$dir"
}
trap cleanup EXIT
trap 'exit 130' HUP INT TERM
mkfifo "$dir/input" || exit 1
exec 3<&0
/usr/bin/setsid -- "$@" <"$dir/input" 3<&- &
agent=$!
cat <&3 >"$dir/input" 3<&- &
pump=$!
exec 3<&-
wait -n "$agent" "$pump"
`;

export type WslTarget = { distribution: string; home: string; cwd: string };

function checkDistribution(distribution: string) {
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,79}$/u.test(distribution))
    throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
}

function checkAbsoluteLinuxPath(path: string) {
  if (!path.startsWith('/') || /[\0\r\n\\]/u.test(path) || path.split('/').includes('..'))
    throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
  return path;
}

function wslExecutable(platform = process.platform) {
  if (platform !== 'win32') throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
  const root = process.env.SystemRoot ?? 'C:\\Windows';
  return win32.join(root, 'System32', 'wsl.exe');
}

function wslEnvironment() {
  // Do not forward Windows variables via WSLENV, including provider credentials.
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'wslenv'),
    ),
    WSLENV: '',
  };
}

export function wslHostFile(distribution: string, linuxPath: string): string {
  checkDistribution(distribution);
  checkAbsoluteLinuxPath(linuxPath);
  return '\\\\wsl.localhost\\' + distribution + linuxPath.replace(/\//gu, '\\');
}

export async function wslPath(distribution: string, path: string): Promise<string> {
  checkDistribution(distribution);
  if (/^(?:\\\\wsl(?:\.localhost|\$)\\)/iu.test(path)) {
    const [, distro, ...pieces] = path.slice(2).split('\\');
    if (distro?.toLowerCase() === distribution.toLowerCase())
      return checkAbsoluteLinuxPath('/' + pieces.join('/'));
  }
  if (!/^[a-z]:[\\/]/iu.test(path)) throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
  try {
    const { stdout } = await run(
      wslExecutable(),
      ['--distribution', distribution, '--exec', 'wslpath', '-a', '-u', path],
      { windowsHide: true, timeout: 5000, maxBuffer: 8192, env: wslEnvironment() },
    );
    return checkAbsoluteLinuxPath(stdout.trimEnd());
  } catch {
    throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
  }
}

export async function resolveWslTarget(
  connection: LocalAgentConnection,
  cwd: string,
): Promise<WslTarget | undefined> {
  const distribution = connection.wslDistribution;
  if (!distribution) return undefined;
  if (!isWslAgentDriver(connection.driver) || !connection.homePath)
    throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
  const home = checkAbsoluteLinuxPath(connection.homePath);
  const executable = checkAbsoluteLinuxPath(connection.executablePath);
  const linuxCwd = await wslPath(distribution, cwd);
  try {
    await run(
      wslExecutable(),
      ['--distribution', distribution, '--exec', '/usr/bin/test', '-x', executable],
      {
        windowsHide: true,
        timeout: 5000,
        maxBuffer: 8192,
        env: wslEnvironment(),
      },
    );
  } catch (error) {
    if (typeof error === 'object' && error && 'code' in error && error.code === 1)
      throw new LocalAgentError('LOCAL_AGENT_NOT_INSTALLED');
    throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
  }
  return { distribution, home, cwd: linuxCwd };
}

export function wslLaunch(
  target: WslTarget,
  driver: 'codex' | 'dsh',
  executable: string,
  args: readonly string[],
  platform = process.platform,
) {
  const command = wslExecutable(platform);
  checkDistribution(target.distribution);
  checkAbsoluteLinuxPath(executable);
  checkAbsoluteLinuxPath(target.home);
  checkAbsoluteLinuxPath(target.cwd);
  const homeVariable = driver === 'codex' ? 'CODEX_HOME' : 'DSH_HOME';
  return {
    executable: command,
    args: [
      '--distribution',
      target.distribution,
      '--cd',
      target.cwd,
      '--exec',
      '/bin/bash',
      '--noprofile',
      '--norc',
      '-c',
      WSL_SUPERVISOR,
      'memoflow-wsl-agent',
      '/usr/bin/env',
      homeVariable + '=' + target.home,
      executable,
      ...args,
    ],
    env: wslEnvironment(),
  };
}

function runWslCommand(args: string[], timeoutMs = 4000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      wslExecutable('win32'),
      args,
      { encoding: 'buffer', windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

function decodeWslUtf16List(raw: Buffer): string[] {
  const hasNulls = raw.includes(0);
  const text = hasNulls ? raw.toString('utf16le') : raw.toString('utf8');
  return text
    .replace(/\uFEFF/gu, '')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && LocalAgentWslDistributionSchema.safeParse(line).success);
}

export async function discoverWslEnvironment(
  driver: 'codex' | 'dsh',
  requestedDistribution?: string,
  platform = process.platform,
): Promise<{
  distributions: string[];
  distribution?: string;
  executablePath?: string;
  homePath?: string;
}> {
  if (platform !== 'win32') return { distributions: [] };
  let distributions: string[] = [];
  try {
    distributions = decodeWslUtf16List(await runWslCommand(['-l', '-q']));
  } catch {
    return { distributions: [] };
  }
  const distribution =
    requestedDistribution && distributions.includes(requestedDistribution)
      ? requestedDistribution
      : distributions[0];
  if (!distribution) return { distributions };

  const folder = driver === 'codex' ? '.codex' : '.dsh';
  try {
    const out = await runWslCommand([
      '--distribution',
      distribution,
      '--exec',
      '/bin/bash',
      '-lc',
      `command -v ${driver} 2>/dev/null || true; printf '\\n%s\\n' "$HOME"`,
    ]);
    const lines = out
      .toString('utf8')
      .split(/\r?\n/u)
      .map((l) => l.trim());
    const bin = lines.find((l) => l.startsWith('/'));
    const home = [...lines].reverse().find((l) => l.startsWith('/'));
    const homePath = home && home !== bin ? `${home.replace(/\/+$/u, '')}/${folder}` : undefined;
    return {
      distributions,
      distribution,
      ...(bin ? { executablePath: bin } : {}),
      ...(homePath ? { homePath } : {}),
    };
  } catch {
    return { distributions, distribution };
  }
}
