import type { components } from '../api/schema.gen';
import type { Team, UserProfile } from '../types/achilles';

type DirectoryEntry = components['schemas']['DirectoryEntryResponse'];
type TeamResponse = components['schemas']['TeamResponse'];

function computeInitials(displayName: string, email: string): string {
  const words = displayName.trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    const first = Array.from(words[0])[0] ?? '';
    const second = Array.from(words[1])[0] ?? '';
    return `${first}${second}`.toUpperCase();
  }
  if (words.length === 1) {
    return (Array.from(words[0])[0] ?? '').toUpperCase();
  }
  return (Array.from(email.trim())[0] ?? '?').toUpperCase();
}

/** Context users updated from the directory: known ids keep their demo-only fields; new ids are appended. */
export function mergeDirectoryUsers(prev: UserProfile[], entries: DirectoryEntry[]): UserProfile[] {
  const entryById = new Map(entries.map((e) => [e.id, e]));
  const seen = new Set<string>();
  const merged = prev.map((user) => {
    seen.add(user.id);
    const entry = entryById.get(user.id);
    if (!entry) return user;
    return {
      ...user,
      name: entry.displayName,
      email: entry.email,
      orgRole: entry.role,
      managerId: entry.managerId ?? undefined,
    };
  });

  for (const entry of entries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    merged.push({
      id: entry.id,
      name: entry.displayName,
      initials: computeInitials(entry.displayName, entry.email),
      email: entry.email,
      orgRole: entry.role,
      managerId: entry.managerId ?? undefined,
      role: '',
      departmentId: '',
      departmentName: '',
      timezone: 'UTC',
      workingHours: '',
      status: 'available',
      avatarColor: '#64748B',
    });
  }
  return merged;
}

/** Context teams replaced by the API list; members come from the lead and the directory's `teamIds`. */
export function mergeDirectoryTeams(
  prev: Team[],
  teams: TeamResponse[],
  entries: DirectoryEntry[],
  spaces: ReadonlyArray<{ id: string; teamId?: string | null }> = []
): Team[] {
  const prevById = new Map(prev.map((t) => [t.id, t]));
  return teams.map((team) => {
    const memberSet = new Set<string>([team.leadId]);
    for (const entry of entries) {
      if (entry.teamIds.includes(team.id)) {
        memberSet.add(entry.id);
      }
    }
    // The linked-space fallback is only for a team the context has not seen; a known team keeps its
    // own value, including a cleared (undefined) default space.
    const known = prevById.get(team.id);
    const defaultSpaceId =
      team.defaultSpaceId ??
      (known ? known.defaultSpaceId : spaces.find((s) => s.teamId === team.id)?.id) ??
      undefined;

    return {
      id: team.id,
      name: team.name,
      handle: team.handle,
      description: team.description,
      leadId: team.leadId,
      memberIds: Array.from(memberSet),
      defaultSpaceId,
    };
  });
}
