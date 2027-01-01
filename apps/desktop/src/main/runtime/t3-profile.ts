import { workspaceWindows } from './t3-workspace-tabs';
import {
  bindT3MobilePairing,
  createT3MobilePairingBinding,
  type T3MobilePairingCapability,
} from './t3-mobile-pairing';
import type { T3BusinessTools } from './t3-business-tools';
import { app } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export interface T3ServiceActivityReport {
  readonly safe: boolean;
  readonly reasons: readonly string[];
  readonly details?: Readonly<Record<string, unknown>>;
}

/** The native page owns the T3 client. Credentials never cross renderer IPC. */
export interface T3ProfileConnection {
  readonly environmentId: string;
  /** OS PID of the managed T3 Node server child process, when exposed. */
  readonly processId?: number;
  /** Loopback T3 origin (desktop side only). */
  readonly httpBaseUrl: string;
  /** LAN relay origin when remote pairing is enabled; upstream stays on loopback. */
  readonly relayBaseUrl?: string;
  readonly signal: AbortSignal;
  readonly closed: Promise<void>;
  authenticate(session: Electron.Session): Promise<void>;
  /**
   * Mint a short-lived bearer access token for the embedded client page (#1984).
   * The stable frontend origin cannot carry the SameSite=Lax session cookie
   * cross-origin, so the page authenticates its backend calls with this token.
   * Absent means the connection predates the stable-origin page.
   */
  bearerToken?(): Promise<string>;
  close(): Promise<void>;
  /** Idle sleep stops the service without revoking persistent pairing auth or history. */
  suspend?(): Promise<void>;
  /** Conservative activity snapshot; absent means the service must stay resident. */
  probeActivity?(): Promise<T3ServiceActivityReport>;
  pairing?: T3MobilePairingCapability;
}

/** Lazy handle stored per Profile database; the T3 host awaits it on open. */
export interface ProfileBusinessToolsHandle {
  ensure(): Promise<T3BusinessTools>;
  invoke: T3BusinessTools['invoke'];
}

export const profileBusinessTools = new WeakMap<object, ProfileBusinessToolsHandle>();
interface T3Host {
  openProfile(options: {
    profileDir: string;
    executable: string;
    entry: string;
    signal: AbortSignal;
    env: NodeJS.ProcessEnv;
    remoteAccessEnabled?: boolean;
    businessTools: T3BusinessTools;
    pairing?: { profileId: string; identityId: string };
  }): Promise<T3ProfileConnection>;
}

// T3 disables scratch projects when its home is inside a Git checkout.
export function resolveT3ProfileDir(profileDir: string, repo: string) {
  const profiles = path.join(repo, '.desktop-dev', 'data', 'profiles');
  if (path.relative(profiles, path.dirname(profileDir)) !== '') return profileDir;
  return path.join(path.dirname(repo), path.basename(repo) + '-dev-t3', path.basename(profileDir));
}

export interface T3MobilePairingOptions {
  profileId: string;
  identityId: string;
  /** Device-local per-Profile opt-in; default false keeps T3 on loopback. */
  remoteAccessEnabled?: boolean;
  isCurrent: () => boolean;
}

export async function openDesktopT3(
  profileDir: string,
  signal: AbortSignal,
  db: object,
  mobilePairing?: T3MobilePairingOptions,
) {
  const handle = profileBusinessTools.get(db);
  if (!handle) throw new Error('T3 business tools unavailable');
  const businessTools = await handle.ensure();
  const pairingBinding = mobilePairing ? createT3MobilePairingBinding(mobilePairing) : undefined;
  const root = app.isPackaged
    ? path.join(process.resourcesPath, 't3')
    : path.resolve(__dirname, '../../../dist/t3');
  const url = pathToFileURL(path.join(root, 'adapter.mjs')).href;
  const adapter: T3Host = await import(/* @vite-ignore */ url);
  const connection: T3ProfileConnection = await adapter.openProfile({
    profileDir: app.isPackaged
      ? profileDir
      : resolveT3ProfileDir(profileDir, path.resolve(root, '../..')),
    businessTools: {
      definitions: businessTools.definitions,
      visibility: businessTools.visibility,
      inventory: businessTools.inventory,
      invoke(name, input, caller) {
        return handle.invoke(name, input, {
          ...caller,
          workspace: workspaceWindows.get(connection),
        });
      },
    },
    signal,
    env: process.env,
    remoteAccessEnabled: mobilePairing?.remoteAccessEnabled === true,
    executable: path.join(root, process.platform === 'win32' ? 'node.exe' : 'node'),
    entry: path.join(root, 'server', 'bin.mjs'),
    ...(pairingBinding
      ? {
          pairing: {
            profileId: pairingBinding.profileId,
            identityId: pairingBinding.identityId,
          },
        }
      : {}),
  });
  return pairingBinding ? bindT3MobilePairing(connection, pairingBinding) : connection;
}
