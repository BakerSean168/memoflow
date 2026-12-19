import { app } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

type Subscription = (
  input: unknown,
  receive: (event: unknown) => void,
  signal: AbortSignal,
) => Promise<void>;

/** Main process access only. T3's own codecs validate commands and decode projections. */
export interface T3ProfileConnection {
  readonly initial: {
    readonly environmentId: string;
    readonly config: unknown;
    readonly shell: unknown;
  };
  readonly closed: Promise<void>;
  close(): Promise<void>;
  updateSettings(input: unknown): Promise<unknown>;
  ensureScratch(): Promise<{ projectId: string }>;
  dispatch(command: unknown): Promise<unknown>;
  wireProjection(threadId?: string): Promise<unknown>;
  projection(threadId: string): Promise<unknown>;
  setupProvider(input: unknown): Promise<unknown>;
  providers(): Promise<unknown>;
  subscribeSetup: Subscription;
  subscribeProviders(receive: (data: unknown) => void, signal: AbortSignal): Promise<void>;
  subscribeProjection(
    threadId: string | undefined,
    receive: (data: unknown) => void,
    signal: AbortSignal,
  ): Promise<void>;
  subscribeShell: Subscription;
  subscribeThread: Subscription;
}

interface T3Host {
  openProfile(options: {
    profileDir: string;
    executable: string;
    entry: string;
    signal: AbortSignal;
    env: NodeJS.ProcessEnv;
  }): Promise<T3ProfileConnection>;
}

export async function openDesktopT3(profileDir: string, signal: AbortSignal) {
  const root = app.isPackaged
    ? path.join(process.resourcesPath, 't3')
    : path.resolve(__dirname, '../../../dist/t3');
  const url = pathToFileURL(path.join(root, 'adapter.mjs')).href;
  const adapter: T3Host = await import(/* @vite-ignore */ url);
  return adapter.openProfile({
    profileDir,
    signal,
    env: process.env,
    executable: path.join(root, process.platform === 'win32' ? 'node.exe' : 'node'),
    entry: path.join(root, 'server', 'bin.mjs'),
  });
}
