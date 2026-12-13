import type { WindowManager } from '../lifecycle/window-manager';
import type { DesktopProfileRuntimeManager } from './desktop-profile-runtime-manager';

/**
 * Window ownership checks shared by every identity-window entry that activates
 * a Profile. The main process, never the renderer, decides when the activated
 * Profile becomes the visible workspace.
 */
export type IdentityWindowManager = Pick<
  WindowManager,
  | 'isProfileAccessWindow'
  | 'isActiveProfileWindow'
  | 'isMainWindowForProfile'
  | 'transitionToMainWindow'
>;

/**
 * Abort an activation as soon as its identity renderer disappears.
 *
 * Credentials, Profile activation and the window transition must never outlive
 * the window that owns the attempt.
 */
export function bindSenderLifetime(sender: Electron.WebContents): {
  signal: AbortSignal;
  dispose: () => void;
} {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (sender.isDestroyed()) controller.abort();
  else sender.once('destroyed', abort);
  return {
    signal: controller.signal,
    dispose: () => sender.removeListener('destroyed', abort),
  };
}

/**
 * Commit an already-activated Profile to its main window from the main process.
 * A renderer that lost ownership can never ask for this after its window is gone.
 */
export async function commitOpenedProfile(
  windowManager: IdentityWindowManager,
  runtime: DesktopProfileRuntimeManager,
  sender: Electron.WebContents,
  profileId: string,
): Promise<boolean> {
  // A second status poll may arrive while the first transition is still opening
  // the same window; that is already the committed outcome, not a reason to
  // roll the Profile back.
  if (windowManager.isMainWindowForProfile(profileId)) return true;
  if (sender.isDestroyed() || !windowManager.isProfileAccessWindow(sender)) return false;
  const resolver = runtime.getActiveProfileResolver();
  if (runtime.getActiveProfileId() !== profileId || !resolver) return false;
  return windowManager.transitionToMainWindow(profileId, resolver.mainWindowStatePath);
}

/** An activation that lost its owner must not leave its Profile active in the background. */
export async function discardOpenedProfile(
  runtime: DesktopProfileRuntimeManager,
  profileId: string,
): Promise<void> {
  if (runtime.getActiveProfileId() !== profileId) return;
  await runtime.deactivateProfile().catch(() => undefined);
}
