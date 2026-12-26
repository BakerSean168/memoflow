import type { InjectionKey } from 'vue';

export type MobileNotificationPermissionState =
  | 'prompt'
  | 'granted'
  | 'denied'
  | 'blocked'
  | 'unavailable';

export interface MobileNotificationPermissionView {
  readonly state: MobileNotificationPermissionState;
  readonly canRequest: boolean;
  readonly canOpenSettings: boolean;
  readonly hasRequestedBefore: boolean;
}

export type MobileNotificationBannerItem =
  | {
      readonly kind: 'single';
      readonly key: string;
      readonly notificationId: string;
      readonly title: string;
      readonly body: string;
    }
  | {
      readonly kind: 'summary';
      readonly key: string;
      readonly count: number;
    }
  | {
      readonly kind: 'permission-denied';
      readonly key: string;
    };

export interface MobileNotificationBannerState {
  readonly current: MobileNotificationBannerItem | null;
}

export interface MobileNotificationPort {
  getPermission(): MobileNotificationPermissionView;
  subscribePermission(listener: (view: MobileNotificationPermissionView) => void): () => void;
  checkPermission(): Promise<MobileNotificationPermissionView>;
  requestPermission(): Promise<MobileNotificationPermissionView>;
  openSettings(): Promise<boolean>;

  getBanner(): MobileNotificationBannerState;
  subscribeBanner(listener: (state: MobileNotificationBannerState) => void): () => void;
  dismissBanner(key?: string): void;
  onBannerClick(item: MobileNotificationBannerItem): void;
}

export const MOBILE_NOTIFICATION_PORT_KEY: InjectionKey<MobileNotificationPort> =
  Symbol('MobileNotificationPort');
