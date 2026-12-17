import './paper.css';
import './crisp.css';
import './night.css';
import './meadow.css';

/**
 * The themes Settings offers. Canopy (../canopy-theme.css) is the default. The others are
 * generated in the same shape, token values only, and `theme-<id>` on <html> applies one.
 * `swatches` are what a theme card shows before its live preview has drawn: page, ink, accent.
 */
export const THEMES = [
  {
    id: 'canopy',
    name: 'Canopy',
    about: 'Calm forest: soft greens, white paper and Georgia headings. The default.',
    swatches: ['#f5f8f6', '#1e2c29', '#195f49'],
  },
  {
    id: 'paper',
    name: 'Paper',
    about: 'Warm editorial: cream paper, ink and terracotta, set in book serifs.',
    swatches: ['#fbf8f2', '#2a2119', '#9e421c'],
  },
  {
    id: 'crisp',
    name: 'Crisp',
    about: 'High-contrast modern: white, near-black and electric blue, square and sharp.',
    swatches: ['#ffffff', '#0b0d12', '#1d3fd1'],
  },
  {
    id: 'night',
    name: 'Night',
    about: 'Always dark: deep navy with moonlit gold, for evenings and late reading.',
    swatches: ['#0f1426', '#e8ebf5', '#f2c56b'],
    darkOnly: true,
  },
  {
    id: 'meadow',
    name: 'Meadow',
    about: 'Playful and bright for a family: butter yellow, violet and rounded shapes.',
    swatches: ['#fff6e3', '#2a1f3d', '#6d28d9'],
  },
] as const satisfies readonly { id: string; name: string; about: string; swatches: readonly string[]; darkOnly?: boolean }[];

export type ThemeId = (typeof THEMES)[number]['id'];
export const themeOf = (id: string) => THEMES.find((t) => t.id === id);
export const isDarkOnly = (id: ThemeId) => !!(themeOf(id) as { darkOnly?: boolean } | undefined)?.darkOnly;
