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

/** Solid fill for a selected block: the bar colour with white text. */
export const TONE_BLOCK_ON = 'bg-[var(--ce-bar)] text-white hover:bg-[var(--ce-bar)]';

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
