import type { NotificationSettingsView } from '../../components/notifications/types';

export type DndChoice = 'off' | '1h' | 'tomorrow_9am' | 'indefinite';

export interface DndUpdate {
  isDndEnabled: boolean;
  dndEndsAt: string | null;
}

const WEEKDAY_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  weekday: 'short',
});

/**
 * Compute the next DND settings payload for a given preset choice.
 */
// dndEndsAt is computed client-side because the user picks the duration here; the server alone decides isDndActive.
export function buildDndUpdate(choice: DndChoice, now: Date = new Date()): DndUpdate {
  switch (choice) {
    case 'off':
      return { isDndEnabled: false, dndEndsAt: null };
    case '1h':
      return {
        isDndEnabled: true,
        dndEndsAt: new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
      };
    case 'tomorrow_9am':
      return {
        isDndEnabled: true,
        dndEndsAt: new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate() + 1,
          9,
          0,
          0,
          0
        ).toISOString(),
      };
    case 'indefinite':
      return { isDndEnabled: true, dndEndsAt: null };
  }
}

/**
 * Format the DND menu trigger label from the current settings and `now`.
 */
export function formatDndTriggerLabel(
  settings: NotificationSettingsView | null,
  now: Date = new Date()
): string {
  if (!settings || !settings.isDndActive) {
    return 'Do not disturb: off';
  }

  if (!settings.dndEndsAt) {
    return 'On';
  }

  const endsAt = new Date(settings.dndEndsAt);
  if (Number.isNaN(endsAt.getTime())) {
    return 'On';
  }

  const hh = String(endsAt.getHours()).padStart(2, '0');
  const mm = String(endsAt.getMinutes()).padStart(2, '0');
  const isSameLocalDay =
    endsAt.getFullYear() === now.getFullYear() &&
    endsAt.getMonth() === now.getMonth() &&
    endsAt.getDate() === now.getDate();

  if (isSameLocalDay) {
    return `Until ${hh}:${mm}`;
  }

  const weekday = WEEKDAY_FORMATTER.format(endsAt);
  return `Until ${weekday} ${hh}:${mm}`;
}
