/** Times of day for working hours, in the 24-hour format the app uses everywhere. */

const STEP_MINUTES = 15;

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** 15-minute steps from 00:00 to 23:45. */
export const TIME_STEPS: readonly string[] = Array.from({ length: (24 * 60) / STEP_MINUTES }, (_, i) => {
  const minutes = i * STEP_MINUTES;
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
});

/**
 * Reads what a person types: "9", "9:30", "930", "0930", "9.30", "9h30", "9.30 pm", "9pm".
 * Returns HH:MM, or null when the text is not a time. `24:00` is accepted only when `allowMidnight`.
 */
export function parseTimeOfDay(input: string, allowMidnight = false): string | null {
  const text = input.trim().toLowerCase().replace(/\s+/g, '');
  const meridiem = /(a|p)\.?m?\.?$/.exec(text);
  const body = meridiem ? text.slice(0, meridiem.index) : text;
  const match = /^(\d{1,2})(?:[:.h]?(\d{2}))?$/.exec(body);
  if (!match) return null;

  let hour = Number(match[1]);
  const minute = match[2] === undefined ? 0 : Number(match[2]);
  if (minute > 59) return null;

  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (meridiem[1] === 'p' ? 12 : 0);
  }

  if (hour === 24 && minute === 0 && allowMidnight) return '24:00';
  if (hour > 23) return null;
  return `${pad(hour)}:${pad(minute)}`;
}

/** The steps the list shows for what is typed: the parsed time when the text parses, otherwise steps containing the typed digits. */
export function filterTimeSteps(query: string, steps: readonly string[], allowMidnight: boolean): string[] {
  const parsed = parseTimeOfDay(query, allowMidnight);
  if (parsed !== null) return steps.includes(parsed) ? [parsed] : [];
  const digits = query.replace(/\D/g, '');
  if (query.trim() === '') return [...steps];
  // Text with no digits and no time (such as "soon") matches no step.
  if (digits === '') return [];
  return steps.filter((step) => step.replace(/\D/g, '').includes(digits));
}
