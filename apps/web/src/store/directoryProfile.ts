import type { components } from '../api/schema.gen';
import { formatWorkingHours } from '../lib/workingHours';
import type { UserProfile } from '../types/achilles';

type DirectoryEntry = components['schemas']['DirectoryEntryResponse'];

/**
 * Overlays the directory profile (job title, department, time zone, working hours) onto users the
 * directory already merged. Users without an entry are returned unchanged.
 */
export function applyDirectoryProfile(
  users: UserProfile[],
  entries: DirectoryEntry[],
  departments: ReadonlyArray<{ id: string; name: string }>
): UserProfile[] {
  const entryById = new Map(entries.map((e) => [e.id, e]));
  const nameById = new Map(departments.map((d) => [d.id, d.name]));
  return users.map((user) => {
    const entry = entryById.get(user.id);
    if (!entry) return user;
    const departmentId = entry.departmentId ?? '';
    return {
      ...user,
      role: entry.jobTitle,
      departmentId,
      departmentName: departmentId ? (nameById.get(departmentId) ?? '') : '',
      timezone: entry.timeZone ?? '',
      workingHours: formatWorkingHours(entry.workingHours),
    };
  });
}
