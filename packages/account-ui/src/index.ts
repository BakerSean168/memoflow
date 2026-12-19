/**
 * Account UI - public surface
 *
 * Owns the Account and Authentication render surfaces extracted from app-vue.
 * Every host capability is reached through `account-ui-host`; the package never
 * imports the host application.
 *
 * @module @memoflow/account-ui
 */

export * from './account';
export * from './authentication';
/**
 * Host boundary types only. The runtime host port lives in the `/host` entry
 * and is provided through `ACCOUNT_UI_HOST_KEY` so a second bundled copy cannot
 * divert from the provided host.
 */
export type { AccountUiHost, ProfileEditorIntent } from './account-ui-host';
