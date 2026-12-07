import type { CalendarSettingsResponse, PatchCalendarSettingsRequest } from '../../api/clients/calendar';
import type { SelectOption } from '../../components/ui/select';

/** ISO weekdays: 1 = Monday to 7 = Sunday. */
export const ISO_WEEKDAYS: ReadonlyArray<{ day: number; label: string }> = [
  { day: 1, label: 'Mon' },
  { day: 2, label: 'Tue' },
  { day: 3, label: 'Wed' },
  { day: 4, label: 'Thu' },
  { day: 5, label: 'Fri' },
  { day: 6, label: 'Sat' },
  { day: 7, label: 'Sun' },
];

export const WEEK_START_OPTIONS: SelectOption<'monday' | 'sunday'>[] = [
  { value: 'monday', label: 'Monday' },
  { value: 'sunday', label: 'Sunday' },
];

export const SETTINGS_FIELDS = [
  '/workingHours/days',
  '/workingHours/start',
  '/workingHours/end',
  '/weekStartsOn',
  '/defaultTimeZone',
] as const;

export type SettingsField = (typeof SETTINGS_FIELDS)[number];
export type SettingsFieldErrors = Partial<Record<SettingsField, string>>;

export interface SettingsDraft {
  workingDays: number[];
  start: string;
  end: string;
  weekStartsOn: 'monday' | 'sunday';
  defaultTimeZone: string;
}

export function draftFromSettings(settings: CalendarSettingsResponse): SettingsDraft {
  return {
    workingDays: [...settings.workingHours.days].sort((a, b) => a - b),
    start: settings.workingHours.start,
    end: settings.workingHours.end,
    weekStartsOn: settings.weekStartsOn === 'sunday' ? 'sunday' : 'monday',
    defaultTimeZone: settings.defaultTimeZone,
  };
}

function sameDays(a: readonly number[], b: readonly number[]): boolean {
  const sa = [...a].sort((x, y) => x - y);
  const sb = [...b].sort((x, y) => x - y);
  return sa.length === sb.length && sa.every((d, i) => d === sb[i]);
}

/** Builds a minimal `PATCH /v1/calendar/settings` body with only the keys that changed. */
export function buildSettingsPatch(
  initial: CalendarSettingsResponse,
  draft: SettingsDraft
): PatchCalendarSettingsRequest {
  const patch: PatchCalendarSettingsRequest = {};
  const hoursChanged =
    !sameDays(initial.workingHours.days, draft.workingDays) ||
    initial.workingHours.start !== draft.start ||
    initial.workingHours.end !== draft.end;

  if (hoursChanged) {
    patch.workingHours = {
      days: [...draft.workingDays].sort((a, b) => a - b),
      start: draft.start,
      end: draft.end,
    };
  }
  if (initial.weekStartsOn !== draft.weekStartsOn) {
    patch.weekStartsOn = draft.weekStartsOn;
  }
  if (initial.defaultTimeZone !== draft.defaultTimeZone) {
    patch.defaultTimeZone = draft.defaultTimeZone;
  }
  return patch;
}

/** Converts ISO weekdays (1..7) to JS weekdays (0 = Sun .. 6 = Sat) for display helpers. */
export function isoDaysToJsDays(isoDays: readonly number[]): number[] {
  return isoDays.map((d) => d % 7).sort((a, b) => a - b);
}
