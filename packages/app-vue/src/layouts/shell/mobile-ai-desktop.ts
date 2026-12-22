export type MobileAiDesktopState =
  | 'unavailable'
  | 'unpaired'
  | 'connecting'
  | 'offline'
  | 'ready'
  | 'revoked'
  | 'account-mismatch';

export interface MobileAiDesktopInput {
  readonly hasSession: boolean;
  readonly desktopState: MobileAiDesktopState | null;
}

export type MobileAiGuideState = 'sign-in-required' | MobileAiDesktopState;

export function resolveMobileAiGuideState(input: MobileAiDesktopInput): MobileAiGuideState {
  if (!input.hasSession) return 'sign-in-required';
  return input.desktopState ?? 'unavailable';
}
