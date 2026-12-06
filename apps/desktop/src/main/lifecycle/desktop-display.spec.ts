import { describe, expect, it, vi } from 'vitest';
import { configureDesktopDisplay } from './desktop-display';

describe('native Linux display selection', () => {
  it('prefers an available Wayland display over Electron’s implicit backend', () => {
    const commandLine = { appendSwitch: vi.fn() };
    configureDesktopDisplay(
      commandLine,
      'linux',
      { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' },
      [],
    );
    expect(commandLine.appendSwitch).toHaveBeenCalledWith('ozone-platform', 'wayland');
  });
  it.each([
    ['--ozone-platform=x11'],
    ['--ozone-platform=wayland'],
    ['--ozone-platform=auto'],
    ['--ozone-platform', 'x11'],
  ])('preserves the explicit display arguments %j', (...args) => {
    const commandLine = { appendSwitch: vi.fn() };
    configureDesktopDisplay(
      commandLine,
      'linux',
      { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' },
      ['electron', 'app', ...args],
    );
    expect(commandLine.appendSwitch).not.toHaveBeenCalled();
  });
  it.each([
    ['linux', {}],
    ['linux', { WAYLAND_DISPLAY: 'wayland-0' }],
    ['linux', { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'x11' }],
    ['win32', { WAYLAND_DISPLAY: 'wayland-0' }],
    ['darwin', { WAYLAND_DISPLAY: 'wayland-0' }],
  ] as const)('retains the existing backend for %s with %j', (platform, env) => {
    const commandLine = { appendSwitch: vi.fn() };
    configureDesktopDisplay(commandLine, platform, env, []);
    expect(commandLine.appendSwitch).not.toHaveBeenCalled();
  });
});
