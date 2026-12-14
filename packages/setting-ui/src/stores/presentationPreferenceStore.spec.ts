import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import piniaPluginPersistedstate from 'pinia-plugin-persistedstate';
import type { UserPreferenceProfile } from '@memoflow/setting-contracts';
import { createTestPinia } from '@memoflow/test-utils';
import { usePresentationPreferenceStore } from './presentation-preference-store';

const profile: UserPreferenceProfile = {
  presentation: { theme: 'dark', language: 'en-US', accent: 'violet' },
  regional: { timeZone: 'UTC', dateStyle: 'medium', timeStyle: '24h', weekStartsOn: 1 },
};

describe('usePresentationPreferenceStore', () => {
  beforeEach(() => {
    createTestPinia();
    vi.stubGlobal('navigator', { language: 'en-US', languages: ['en-US'] });
  });

  it('normalizes locale and theme through direct setters', () => {
    const store = usePresentationPreferenceStore();
    store.setLocale('zh-CN');
    store.setTheme('dark');
    expect(store.locale).toBe('zh-CN');
    expect(store.theme).toBe('dark');

    // An unknown stored value is untrustworthy, so it falls back to the
    // follow-system marker rather than silently pinning a locale.
    store.setLocale('fr-FR' as never);
    store.setTheme('sepia' as never);
    expect(store.locale).toBe('system');
    expect(store.resolvedLocale).toBe('en-US');
    expect(store.theme).toBe('auto');
  });

  it('keeps the stored follow-system marker separate from the resolved locale', () => {
    const store = usePresentationPreferenceStore();
    store.setLocale('system');
    expect(store.locale).toBe('system');
    expect(store.resolvedLocale).toBe('en-US');

    store.setLocale('zh-CN');
    expect(store.locale).toBe('zh-CN');
    expect(store.resolvedLocale).toBe('zh-CN');
  });

  it('defaults the accent to brand gold and rejects unknown values', () => {
    const store = usePresentationPreferenceStore();
    expect(store.accent).toBe('brand-gold');
    expect(store.lightAccent).toBe('brand-gold');
    expect(store.darkAccent).toBe('brand-gold');

    store.setAccent('ocean-blue');
    expect(store.accent).toBe('ocean-blue');
    expect(store.lightAccent).toBe('ocean-blue');
    expect(store.darkAccent).toBe('ocean-blue');

    store.setAccent('amber' as never);
    expect(store.accent).toBe('brand-gold');
  });

  it('allows independent light and dark accent selection', () => {
    const store = usePresentationPreferenceStore();
    store.setTheme('light');
    store.setLightAccent('ocean-blue');
    store.setDarkAccent('violet');

    expect(store.lightAccent).toBe('ocean-blue');
    expect(store.darkAccent).toBe('violet');
    expect(store.accent).toBe('ocean-blue');

    store.setTheme('dark');
    expect(store.accent).toBe('violet');
  });

  it('syncs only from the canonical UserPreferenceProfile', () => {
    const store = usePresentationPreferenceStore();
    store.syncFromUserPreferenceProfile(profile);
    expect(store.locale).toBe('en-US');
    expect(store.theme).toBe('dark');
    expect(store.accent).toBe('violet');
    expect(store.lightAccent).toBe('violet');
    expect(store.darkAccent).toBe('violet');
  });

  it('syncs independent accents from a modern UserPreferenceProfile', () => {
    const store = usePresentationPreferenceStore();
    store.syncFromUserPreferenceProfile({
      ...profile,
      presentation: {
        theme: 'light',
        language: 'zh-CN',
        accent: 'ocean-blue',
        lightAccent: 'ocean-blue',
        darkAccent: 'emerald-green',
      },
    });
    expect(store.theme).toBe('light');
    expect(store.lightAccent).toBe('ocean-blue');
    expect(store.darkAccent).toBe('emerald-green');
    expect(store.accent).toBe('ocean-blue');
  });

  it('falls back to brand gold when the canonical profile predates accents', () => {
    const store = usePresentationPreferenceStore();
    store.setAccent('rose-red');
    const legacyProfile = {
      ...profile,
      presentation: { theme: 'light', language: 'zh-CN' },
    } as unknown as UserPreferenceProfile;

    store.syncFromUserPreferenceProfile(legacyProfile);

    expect(store.theme).toBe('light');
    expect(store.accent).toBe('brand-gold');
    expect(store.lightAccent).toBe('brand-gold');
    expect(store.darkAccent).toBe('brand-gold');
  });

  it('persists locale, theme, and accents under the presentation-preference key', async () => {
    localStorage.clear();
    const pinia = createPinia();
    pinia.use(piniaPluginPersistedstate);
    createApp({}).use(pinia);
    setActivePinia(pinia);

    const store = usePresentationPreferenceStore();
    store.setLightAccent('ocean-blue');
    store.setDarkAccent('violet');
    await nextTick();

    expect(JSON.parse(localStorage.getItem('presentation-preference') ?? '{}')).toEqual({
      // Only the stored preference is persisted; the resolved locale is derived.
      locale: 'system',
      theme: 'auto',
      accent: 'ocean-blue',
      lightAccent: 'ocean-blue',
      darkAccent: 'violet',
    });
  });

  it('hydrates and migrates legacy local storage state without lightAccent/darkAccent', async () => {
    localStorage.clear();
    localStorage.setItem(
      'presentation-preference',
      JSON.stringify({ locale: 'en-US', theme: 'light', accent: 'violet' }),
    );
    const pinia = createPinia();
    pinia.use(piniaPluginPersistedstate);
    createApp({}).use(pinia);
    setActivePinia(pinia);

    const store = usePresentationPreferenceStore();
    expect(store.locale).toBe('en-US');
    expect(store.resolvedLocale).toBe('en-US');
    expect(store.accent).toBe('violet');
    expect(store.lightAccent).toBe('violet');
    expect(store.darkAccent).toBe('violet');
  });

  it('re-derives the resolved locale when hydrating a persisted follow-system marker', async () => {
    localStorage.clear();
    localStorage.setItem(
      'presentation-preference',
      JSON.stringify({ locale: 'system', theme: 'auto', accent: 'brand-gold' }),
    );
    const pinia = createPinia();
    pinia.use(piniaPluginPersistedstate);
    createApp({}).use(pinia);
    setActivePinia(pinia);

    const store = usePresentationPreferenceStore();
    expect(store.locale).toBe('system');
    expect(store.resolvedLocale).toBe('en-US');
  });
});
