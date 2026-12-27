// The themes on offer: whole ones, and legible.
import { describe, expect, it } from 'bun:test';
import { resolveColor, colorMapper } from '../../model/color';
import { colorScheme, fonts } from '../../model/keyValues';
import { SEED_COLORS } from '../../model/seed';
import type { ColorValue } from '../../model/styleValues';
import { THEMES } from '../looks/themes';

const linear = (part: number) => (part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4);
const luminance = (hex: string) => [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => sum + weight * linear(parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255), 0);
function contrast(one: string, two: string): number {
  const [light, dark] = [luminance(one), luminance(two)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

describe('the themes on offer', () => {
  it('are at least six whole ones with their own names, the one of a new deck first', () => {
    expect(THEMES.length).toBeGreaterThanOrEqual(6);
    expect(new Set(THEMES.map((theme) => theme.name)).size).toBe(THEMES.length);
    for (const theme of THEMES) expect([theme.name, colorScheme(theme.colors) !== null, fonts(theme.fonts) !== null]).toStrictEqual([theme.name, true, true]);
    expect([THEMES[0].colors, THEMES[0].fonts]).toStrictEqual([SEED_COLORS, { major: 'Arial', minor: 'Arial' }]);
  });

  it('keep text at 4.5 to 1 or more on what it stands on', () => {
    const weak = THEMES.flatMap(({ name, colors }) => {
      const palette = { colors, map: colorMapper([]) };
      const hex = (value: ColorValue) => resolveColor(value, palette).hex;
      // The pairs that the styles of a new deck and a filled shape draw.
      const pairs: [ColorValue, ColorValue][] = [
        [{ c: 'tx1' }, { c: 'bg1' }],
        [{ c: 'tx2' }, { c: 'bg2' }],
        [{ c: 'tx2' }, { c: 'bg1' }],
        [{ c: 'tx1' }, { c: 'bg2' }],
        [{ c: 'tx1', mod: 65_000, off: 35_000 }, { c: 'bg1' }],
        // A slide on the second background with the footer of the first, and words on a filled shape.
        [{ c: 'tx1', mod: 65_000, off: 35_000 }, { c: 'bg2' }],
        ...(['accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6'] as const).map((accent): [ColorValue, ColorValue] => [{ c: 'lt1' }, { c: accent }]),
        ...(['accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'] as const).map(
          (accent): [ColorValue, ColorValue] => [{ c: accent }, { c: 'bg1' }],
        ),
      ];
      return pairs.flatMap(([text, ground]) => (contrast(hex(text), hex(ground)) < 4.5 ? [`${name}: ${text.c}${text.mod ? ' muted' : ''} on ${ground.c}`] : []));
    });
    expect(weak).toStrictEqual([]);
  });
});
