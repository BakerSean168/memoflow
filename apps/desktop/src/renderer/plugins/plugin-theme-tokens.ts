import type { PluginThemeTokens } from '@memoflow/plugin-contracts';

export interface PluginThemeSource {
  readonly mode: 'light' | 'dark';
  readonly accent: string;
  /** Reads a resolved custom property, e.g. `getComputedStyle(root).getPropertyValue(name)`. */
  readonly read: (token: string) => string;
  readonly fontSizeBase: string;
}

const HSL_TOKENS = {
  background: '--background',
  surface: '--card',
  foreground: '--foreground',
  muted: '--muted-foreground',
  border: '--border',
  accent: '--primary',
  danger: '--destructive',
} as const;

const FALLBACK: Record<keyof typeof HSL_TOKENS, string> = {
  background: 'hsl(0 0% 100%)',
  surface: 'hsl(0 0% 100%)',
  foreground: 'hsl(240 10% 3.9%)',
  muted: 'hsl(240 3.8% 46%)',
  border: 'hsl(240 5.9% 90%)',
  accent: 'hsl(37 91% 40%)',
  danger: 'hsl(0 84.2% 60.2%)',
};

const hsl = (source: PluginThemeSource, token: keyof typeof HSL_TOKENS) => {
  const raw = source.read(HSL_TOKENS[token]).trim();
  return raw ? `hsl(${raw})` : FALLBACK[token];
};

const radiusScale = (value: string) => {
  const match = value.trim().match(/^([\d.]+)(rem|px|em)$/);
  if (!match) return { sm: '0.125rem', md: value.trim() || '0.375rem', lg: '0.5rem' };
  const size = Number(match[1]);
  const unit = match[2];
  return { sm: `${size / 2}${unit}`, md: `${size}${unit}`, lg: `${size * 1.5}${unit}` };
};

/** Semantic tokens only; never forwards arbitrary CSS text from the host page. */
export function createPluginThemeTokens(source: PluginThemeSource): PluginThemeTokens {
  const radius = radiusScale(source.read('--radius'));
  return {
    mode: source.mode,
    accent: source.accent || 'brand-gold',
    color: {
      background: hsl(source, 'background'),
      surface: hsl(source, 'surface'),
      foreground: hsl(source, 'foreground'),
      muted: hsl(source, 'muted'),
      border: hsl(source, 'border'),
      accent: hsl(source, 'accent'),
      danger: hsl(source, 'danger'),
    },
    radius,
    typography: {
      fontFamily: source.read('--font-sans').trim() || 'system-ui, sans-serif',
      fontSizeBase: source.fontSizeBase || '16px',
    },
  };
}
