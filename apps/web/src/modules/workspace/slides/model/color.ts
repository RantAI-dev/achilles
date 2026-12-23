// Rule R6: a colour of the document to the colour that is drawn. 64-bit floats, rounded once.
import type { Color } from '../deck';
import { PLAIN_MAP } from './defaults';
import type { ColorMap, ColorScheme } from './keyValues';
import { ALL, SCHEME_NAMES, THEME_NAMES, type ColorValue, type SchemeName, type ThemeName } from './styleValues';

export interface Palette {
  colors: ColorScheme;
  /** Every theme name to the name of the scheme it stands for. */
  map: Readonly<Record<ThemeName, SchemeName>>;
}

/** The one colour map of a page from those of itself, its layout and its master, nearest first. */
export function colorMapper(maps: readonly (ColorMap | null)[]): Palette['map'] {
  const all = [...maps, PLAIN_MAP];
  return Object.fromEntries(
    THEME_NAMES.map((name) => {
      const found = all.map((map) => (map as Record<string, SchemeName> | null)?.[name]).find((to) => to !== undefined);
      return [name, found ?? (SCHEME_NAMES.includes(name as SchemeName) ? name : 'dk1')];
    }),
  ) as Palette['map'];
}

const toLinear = (part: number) => (part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4);
const fromLinear = (part: number) => (part <= 0.04045 / 12.92 ? part * 12.92 : 1.055 * part ** (1 / 2.4) - 0.055);

export function resolveColor(value: ColorValue, palette: Palette): Color {
  const source = value.c.startsWith('#') ? value.c : palette.colors[palette.map[value.c as ThemeName]];
  let parts = [1, 3, 5].map((at) => parseInt(source.slice(at, at + 2), 16) / 255);
  const { tint, shade, mod, off } = value;
  if (tint !== undefined || shade !== undefined) {
    parts = parts.map((part) => {
      let linear = toLinear(part);
      if (tint !== undefined) linear = linear * (tint / ALL) + 1 - tint / ALL;
      if (shade !== undefined) linear *= shade / ALL;
      return fromLinear(linear);
    });
  }
  if (mod !== undefined || off !== undefined) parts = lightened(parts, (mod ?? ALL) / ALL, (off ?? 0) / ALL);
  const hex = parts.map((part) => Math.floor(Math.min(1, Math.max(0, part)) * 255 + 0.5).toString(16).padStart(2, '0'));
  return { hex: `#${hex.join('')}`, alpha: value.alpha ?? ALL };
}

/** The HSL lightness times `mod` plus `off`, hue and saturation kept. */
function lightened(parts: number[], mod: number, off: number): number[] {
  const light = (Math.max(...parts) + Math.min(...parts)) / 2;
  const next = Math.min(1, Math.max(0, light * mod + off));
  // With hue and saturation kept, each part's distance from the lightness grows as the chroma does.
  const room = 1 - Math.abs(2 * light - 1);
  const scale = room === 0 ? 0 : (1 - Math.abs(2 * next - 1)) / room;
  return parts.map((part) => next + (part - light) * scale);
}
