/* The themes on offer. Every text colour keeps 4.5 to 1 on the background it stands on. */
import type { ColorScheme, Fonts } from '../../model/keyValues';
import { SEED_COLORS } from '../../model/seed';
import { SCHEME_NAMES } from '../../model/styleValues';

export interface OwnTheme { name: string; colors: ColorScheme; fonts: Fonts }

/** The colours in the order of `SCHEME_NAMES`. */
function theme(name: string, hex: string, major: string, minor: string): OwnTheme {
  const parts = hex.split(' ');
  const colors = Object.fromEntries(SCHEME_NAMES.map((key, i) => [key, `#${parts[i]}`])) as ColorScheme;
  return { name, colors, fonts: { major, minor } };
}

export const THEMES: readonly OwnTheme[] = [
  { name: 'Plain', colors: SEED_COLORS, fonts: { major: 'Arial', minor: 'Arial' } },
  theme('Paper', '1C130C FDF8EF 4A3728 F3E9D7 9A3412 92400E 3F6212 9F1239 115E59 7C2D12 1E40AF 6B21A8', 'Georgia', 'Calibri'),
  // Dark: `lt1` is what the slide is filled with and `dk1` what is written on it.
  theme('Night', 'F8FAFC 0F172A E2E8F0 1E293B 7DB4FF FDBA74 86EFAC D8B4FE 67E8F9 F9A8D4 93C5FD C4B5FD', 'Verdana', 'Verdana'),
  theme('Forest', '121815 F7FAF5 1E3A2B E5EFDF 166534 854D0E 3F6212 115E59 7C2D12 5B21B6 1D4ED8 6D28D9', 'Cambria', 'Calibri'),
  theme('Ocean', '0B1F33 F5FAFF 12395B DCEEFB 0B5394 0F766E 1D4ED8 4338CA 155E75 9F1239 1D4ED8 6D28D9', 'Calibri', 'Calibri'),
  theme('Plum', '241326 FFF9FB 4A1D4F F5E6EF 86198F BE123C 9D174D 5B21B6 1E40AF 9A3412 1D4ED8 6D28D9', 'Times New Roman', 'Georgia'),
];

/** The one on offer that a master has, by its colours and fonts. */
export function themeOf({ palette, fonts }: { palette: { colors: ColorScheme }; fonts: Fonts }): OwnTheme | undefined {
  return THEMES.find(
    (each) =>
      each.fonts.major === fonts.major &&
      each.fonts.minor === fonts.minor &&
      SCHEME_NAMES.every((key) => each.colors[key].toLowerCase() === palette.colors[key].toLowerCase()),
  );
}
