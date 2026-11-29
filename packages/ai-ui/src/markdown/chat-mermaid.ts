/**
 * Lazily loaded Mermaid renderer for chat diagrams.
 *
 * The Mermaid runtime is a large dependency, so it is imported only when a
 * message actually contains a diagram. Theme variables come from the live
 * MemoFlow semantic tokens so diagrams follow the app theme instead of
 * hard-coded colors.
 */

type MermaidApi = (typeof import('mermaid'))['default'];

let mermaidLoad: Promise<MermaidApi | null> | null = null;
let diagramSequence = 0;

function hslToken(name: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (!value) return fallback;
  // Theme tokens store an HSL triple; Mermaid's color parser expects commas.
  const [hue, saturation, lightness] = value.split(/\s+/);
  if (!hue || !saturation || !lightness) return fallback;
  return `hsl(${hue}, ${saturation}, ${lightness})`;
}

function fontFamilyToken(): string {
  if (typeof window === 'undefined') return 'sans-serif';
  return getComputedStyle(document.body).fontFamily || 'sans-serif';
}

function readThemeVariables(): Record<string, string> {
  return {
    background: hslToken('--background', '#ffffff'),
    primaryColor: hslToken('--card', '#ffffff'),
    primaryTextColor: hslToken('--foreground', '#111111'),
    primaryBorderColor: hslToken('--border', '#d4d4d8'),
    lineColor: hslToken('--muted-foreground', '#71717a'),
    secondaryColor: hslToken('--muted', '#f4f4f5'),
    secondaryTextColor: hslToken('--muted-foreground', '#71717a'),
    tertiaryColor: hslToken('--secondary', '#f4f4f5'),
    tertiaryTextColor: hslToken('--foreground', '#111111'),
    fontFamily: fontFamilyToken(),
  };
}

async function loadChatMermaid(): Promise<MermaidApi | null> {
  mermaidLoad ??= import('mermaid')
    .then(({ default: mermaid }) => {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: 'base',
        themeVariables: readThemeVariables(),
      });
      return mermaid;
    })
    .catch(() => null);
  return mermaidLoad;
}

/** Render one Mermaid diagram to SVG; throws when the runtime or the source is invalid. */
export async function renderChatMermaid(source: string): Promise<string> {
  const mermaid = await loadChatMermaid();
  if (!mermaid) throw new Error('Mermaid runtime is unavailable.');
  diagramSequence += 1;
  const { svg } = await mermaid.render(`ai-chat-mermaid-${diagramSequence}`, source);
  return svg;
}
