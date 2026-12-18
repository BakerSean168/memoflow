import { createApp } from 'vue';
import { createPinia } from 'pinia';
import { APP_TITLE_NAME } from '@memoflow/assets';

import AuthApp from '../AuthApp.vue';
import { installAuthServices } from '../platform/di-auth';
import { createAuthI18n } from '../auth/i18n';
import { prewarmMainAppBootstrap } from './prewarm';
import {
  applyAuthLocale,
  applyAuthTheme,
  readPresentationPreferenceState,
} from '../auth/presentation';
import { initWebRuntime } from '../platform/mobile/runtime';

export async function bootstrapAuthApp() {
  // Resolve the bundled runtime before the auth client is composed so the login
  // page can sign in against the discovered server with a Bearer token.
  await initWebRuntime();

  const app = createApp(AuthApp);

  const presentation = readPresentationPreferenceState();
  applyAuthTheme();
  applyAuthLocale(presentation.locale);

  // Pinia drives the shared authentication store, which persists the structured
  // password-mutation receipt across page reloads.
  app.use(createPinia());
  app.use(createAuthI18n(presentation.locale));
  app.use(installAuthServices);
  app.mount('#app');
  document.title = APP_TITLE_NAME;

  prewarmMainAppBootstrap();
}
