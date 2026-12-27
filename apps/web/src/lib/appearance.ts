/**
 * The icon and colour people pick for a team, a department or a user group. Without a pick the app
 * draws the automatic icon. The rules match `crates/achilles-contacts/src/appearance.rs`.
 */
export interface Appearance {
  /** An icon name (`rocket`) or one emoji. */
  icon?: string | null;
  color?: string | null;
}

/** The shared accent tones (`cal-tone-*`), in the order the picker shows them. */
export const APPEARANCE_COLORS = ['blue', 'purple', 'teal', 'green', 'yellow', 'orange', 'red', 'pink', 'gray'] as const;
export type AppearanceColor = (typeof APPEARANCE_COLORS)[number];

const ICON_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const PICTOGRAPH =
  '\\u{a9}\\u{ae}\\u{203c}\\u{2049}\\u{2122}\\u{2139}\\u{2190}-\\u{21ff}\\u{2300}-\\u{23ff}\\u{25a0}-\\u{27bf}\\u{2900}-\\u{297f}\\u{2b00}-\\u{2bff}\\u{3030}\\u{303d}\\u{3297}\\u{3299}\\u{1f000}-\\u{1faff}';
const KEYCAP = '[0-9#*]\\u{fe0f}?\\u{20e3}';
const EMOJI = new RegExp(`^(?:${KEYCAP}|(?=.*[${PICTOGRAPH}])[${PICTOGRAPH}\\u{200d}\\u{fe0f}\\u{e0020}-\\u{e007f}]{1,16})$`, 'u');

export const isIconName = (value: string): boolean => ICON_NAME.test(value);
export const isEmoji = (value: string): boolean => EMOJI.test(value);
export const isAppearanceColor = (value: string): value is AppearanceColor =>
  (APPEARANCE_COLORS as readonly string[]).includes(value);

/** What a request sends: only the parts that differ from what is stored, or were picked for something new. */
export function appearanceChanges(next: Appearance, saved: Appearance = {}): Appearance {
  const changes: Appearance = {};
  for (const key of ['icon', 'color'] as const) {
    if ((next[key] ?? null) !== (saved[key] ?? null)) changes[key] = next[key] ?? null;
  }
  return changes;
}

/** The first emoji someone typed or pasted, whole: a family or a flag counts as one. */
export function firstEmoji(text: string): string | null {
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)) {
    if (isEmoji(segment)) return segment;
  }
  return null;
}
