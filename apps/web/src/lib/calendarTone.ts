import type { CalendarEvent } from '../types/achilles';

type EventColor = CalendarEvent['color'];

/**
 * Calendar event colours in the Notion Calendar style: a pastel block, a
 * thick bar on the left and the title in a deep shade of the same hue. The
 * values live in index.css as `.cal-tone-*`; each class sets `--ce-bar`,
 * `--ce-bg` and `--ce-text` for the element and its children.
 */
export type CalendarTone = 'blue' | 'orange' | 'purple' | 'yellow' | 'red' | 'green' | 'gray';

/** The stored event colours, shown with the nearest Notion Calendar tone. */
export const TONE_OF: Record<EventColor, CalendarTone> = {
  blue: 'blue',
  emerald: 'green',
  amber: 'orange',
  sky: 'purple',
};

export const toneClass = (tone: CalendarTone) => `cal-tone-${tone}`;

/** Block fill and text, for event blocks and all-day chips. */
export const TONE_BLOCK = 'bg-[var(--ce-bg)] text-[var(--ce-text)] border-transparent hover:bg-[var(--ce-bg-hover)]';

/** Solid fill for the event going on now: the darker mark shade, so white text reads on every tone. */
export const TONE_BLOCK_NOW = 'bg-[var(--ce-now)] text-white hover:bg-[var(--ce-now)]';

export const COLOR_STYLES: Record<EventColor, string> = {
  blue: `${toneClass('blue')} ${TONE_BLOCK}`,
  emerald: `${toneClass('green')} ${TONE_BLOCK}`,
  amber: `${toneClass('orange')} ${TONE_BLOCK}`,
  sky: `${toneClass('purple')} ${TONE_BLOCK}`,
};

/** Solid tone colour, for bars, dots and layer swatches. */
export const COLOR_BAR: Record<EventColor, string> = {
  blue: `${toneClass('blue')} bg-[var(--ce-bar)]`,
  emerald: `${toneClass('green')} bg-[var(--ce-bar)]`,
  amber: `${toneClass('orange')} bg-[var(--ce-bar)]`,
  sky: `${toneClass('purple')} bg-[var(--ce-bar)]`,
};

/** Today's date marker: a red rounded square with a white number. */
export const TODAY_BADGE = 'rounded-[6px] bg-[var(--cal-today)] text-white';

const BRIGHT: CalendarTone[] = ['blue', 'orange', 'purple', 'yellow', 'red', 'green'];

/** A steady bright tone for a name or id, for things with no colour of their own. */
export function toneForSeed(seed: string): CalendarTone {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0;
  return BRIGHT[Math.abs(h) % BRIGHT.length];
}

/**
 * The tone nearest a hex colour's hue, so a person's avatar keeps their colour in the Notion
 * palette. Greys and near-greys have no hue to keep, so they get a bright tone from `seed`.
 */
export function toneForColor(color: string, seed: string): CalendarTone {
  const m = /^#([0-9a-f]{6})$/i.exec(color);
  if (!m) return toneForSeed(seed);
  const n = parseInt(m[1], 16);
  const [r, g, b] = [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const l = (max + min) / 2;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  if (s < 0.35) return toneForSeed(seed);
  let hue = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  hue = (hue * 60 + 360) % 360;
  if (hue < 15 || hue >= 330) return 'red';
  if (hue < 42) return 'orange';
  if (hue < 70) return 'yellow';
  if (hue < 175) return 'green';
  if (hue < 250) return 'blue';
  return 'purple';
}
