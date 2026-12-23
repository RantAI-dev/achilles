import { getInitials } from '../lib/initials';
import type { components } from '../api/schema.gen';
import type { Team, UserProfile } from '../types/achilles';

type DirectoryEntry = components['schemas']['DirectoryEntryResponse'];
type TeamResponse = components['schemas']['TeamResponse'];

function computeInitials(displayName: string, email: string): string {
  return getInitials(displayName, (Array.from(email.trim())[0] ?? '?').toUpperCase());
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
    // An explicit null is the server's answer (the link was cleared), so it wins over every
    // fallback. Only an absent field falls back: to a known team's own value, else to the first
    // context space linked to a team the context has not seen.
    const known = prevById.get(team.id);
    const defaultSpaceId =
      team.defaultSpaceId === undefined
        ? ((known ? known.defaultSpaceId : spaces.find((s) => s.teamId === team.id)?.id) ?? undefined)
        : (team.defaultSpaceId ?? undefined);

    return {
      id: team.id,
      name: team.name,
      handle: team.handle,
      description: team.description,
      leadId: team.leadId,
      memberIds: Array.from(memberSet),
      defaultSpaceId,
      icon: team.icon,
      color: team.color,
    };
  });
}
