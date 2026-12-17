const DAY_MS = 86_400_000;

/** The server takes at most 365 days from its own clock; the minute covers the way there. */
const MAX_AHEAD_MS = 365 * DAY_MS - 60_000;

/** The local calendar day of an instant, as a date field holds it. */
function dateOnly(instant: number): string {
  const offset = new Date(instant).getTimezoneOffset() * 60_000;
  return new Date(instant - offset).toISOString().slice(0, 10);
}

/** The first and the last day a date field may offer. */
export function expiryDateRange(now = Date.now()): { min: string; max: string } {
  return { min: dateOnly(now), max: dateOnly(now + MAX_AHEAD_MS) };
}

export function presetExpiry(days: number): string {
  return new Date(Date.now() + days * DAY_MS).toISOString();
}

/** The end of the picked day, so the link still opens on it, within the server's limit; or why not. */
export function pickedExpiry(
  date: string,
  now = Date.now()
): { instant: string } | { error: string } {
  if (!date) return { error: 'Pick a date for the expiry.' };
  const picked = new Date(`${date}T23:59:59`).getTime();
  if (Number.isNaN(picked) || picked <= now) return { error: 'Pick a date in the future.' };
  if (date > expiryDateRange(now).max) return { error: 'Pick a date at most 365 days ahead.' };
  return { instant: new Date(Math.min(picked, now + MAX_AHEAD_MS)).toISOString() };
}
