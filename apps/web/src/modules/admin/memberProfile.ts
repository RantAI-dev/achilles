import type { PatchMemberProfileRequest, WorkingHours } from '../../api/clients/contacts';
import timeZoneNames from './timeZones.json';

/** Copy of the server's list (crates/achilles-contacts/data/time-zones.txt); __tests__/timeZones.test.ts keeps it equal. */
export const TIME_ZONES: readonly string[] = timeZoneNames;

export const JOB_TITLE_MAX = 120;

export interface ProfileDraft {
  departmentId: string | null;
  jobTitle: string;
  timeZone: string | null;
  workingHours: WorkingHours | null;
}

export type ProfileField = '/jobTitle' | '/timeZone' | '/workingHours/days' | '/workingHours/start' | '/workingHours/end';
export type ProfileFieldErrors = Partial<Record<ProfileField, string>>;

const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function draftFromValues(values: {
  departmentId?: string | null;
  jobTitle?: string;
  timeZone?: string | null;
  workingHours?: WorkingHours | null;
} | undefined): ProfileDraft {
  return {
    departmentId: values?.departmentId ?? null,
    jobTitle: values?.jobTitle ?? '',
    timeZone: values?.timeZone ?? null,
    workingHours: values?.workingHours ?? null,
  };
}

function sameHours(a: WorkingHours | null, b: WorkingHours | null): boolean {
  if (a === null || b === null) return a === b;
  const sortedA = [...a.days].sort((x, y) => x - y);
  const sortedB = [...b.days].sort((x, y) => x - y);
  return (
    a.start === b.start &&
    a.end === b.end &&
    sortedA.length === sortedB.length &&
    sortedA.every((d, i) => d === sortedB[i])
  );
}

/**
 * The body for `PATCH /v1/admin/users/{id}/profile`: only the keys that differ from `initial`.
 * An empty job title is sent as `""` because the server rejects `null` there.
 */
export function buildProfilePatch(initial: ProfileDraft, draft: ProfileDraft): PatchMemberProfileRequest {
  const patch: PatchMemberProfileRequest = {};
  if (draft.departmentId !== initial.departmentId) patch.departmentId = draft.departmentId;
  const title = draft.jobTitle.trim();
  if (title !== initial.jobTitle) patch.jobTitle = title;
  if (draft.timeZone !== initial.timeZone) patch.timeZone = draft.timeZone;
  if (!sameHours(draft.workingHours, initial.workingHours)) {
    patch.workingHours = draft.workingHours === null ? null : {
      days: [...draft.workingHours.days].sort((a, b) => a - b),
      start: draft.workingHours.start,
      end: draft.workingHours.end,
    };
  }
  return patch;
}

/** Client-side checks that mirror the server's rules, keyed by the same JSON pointers. */
export function validateProfileDraft(draft: ProfileDraft): ProfileFieldErrors {
  const errors: ProfileFieldErrors = {};
  if (draft.jobTitle.trim().length > JOB_TITLE_MAX) {
    errors['/jobTitle'] = `Job title must be ${JOB_TITLE_MAX} characters or fewer.`;
  }
  if (draft.timeZone !== null && !TIME_ZONES.includes(draft.timeZone)) {
    errors['/timeZone'] = 'Pick a time zone from the list.';
  }
  const hours = draft.workingHours;
  if (hours) {
    if (hours.days.length === 0) {
      errors['/workingHours/days'] = 'Pick at least one working day.';
    }
    const startError = startTimeError(hours.start);
    const endError = endTimeError(hours.end);
    if (startError) errors['/workingHours/start'] = startError;
    if (endError) errors['/workingHours/end'] = endError;
    if (!startError && !endError && hours.start >= hours.end) {
      errors['/workingHours/end'] = 'The end must be after the start.';
    }
  }
  return errors;
}

export function startTimeError(value: string): string | null {
  return HH_MM.test(value) ? null : 'Use HH:MM, for example 09:00.';
}

export function endTimeError(value: string): string | null {
  return value === '24:00' || HH_MM.test(value) ? null : 'Use HH:MM, or 24:00 for midnight.';
}
