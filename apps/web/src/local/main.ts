import { createApp } from 'vue';
import LocalProfile from './LocalProfile.vue';

if (
  import.meta.env.DEV &&
  import.meta.env.MODE === 'local-fixture' &&
  location.hostname === '127.0.0.1' &&
  window.top === window
) {
  createApp(LocalProfile).mount('#app');
}
