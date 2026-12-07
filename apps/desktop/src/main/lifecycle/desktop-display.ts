import type { CommandLine } from 'electron';

/** Match a native Wayland session while preserving explicit backend arguments.
 * A socket alone is insufficient: mixed WSLg sessions also expose Wayland, but
 * the real workspace can stop resizing there even when a small probe works.
 * Electron's implicit X11 switch is not necessarily present in user argv. */
export function configureDesktopDisplay(
  commandLine: Pick<CommandLine, 'appendSwitch'>,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
): void {
  if (
    platform === 'linux' &&
    env.WAYLAND_DISPLAY &&
    env.XDG_SESSION_TYPE === 'wayland' &&
    !argv.some((arg) => arg === '--ozone-platform' || arg.startsWith('--ozone-platform='))
  )
    commandLine.appendSwitch('ozone-platform', 'wayland');
}
