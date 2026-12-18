import type { DirectoryEntryResponse } from '../../../../api/clients/contacts';
import type { OrgRole, UserProfile } from '../../../../types/achilles';
import { getInitials } from '../../../../lib/initials';

export interface PersonOption {
  id: string;
  name: string;
  email: string;
  orgRole: OrgRole;
  jobTitle: string;
  teamIds: string[];
}

export function fromDirectory(entry: DirectoryEntryResponse): PersonOption {
  return {
    id: entry.id,
    name: entry.displayName,
    email: entry.email,
    orgRole: entry.role,
    jobTitle: entry.jobTitle,
    teamIds: entry.teamIds,
  };
}

export function fromProfile(user: UserProfile): PersonOption {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    orgRole: user.orgRole,
    jobTitle: user.role,
    teamIds: [],
  };
}

/** Deduplicated people for pickers: the directory first, then the signed-in person. */
export function mergePeople(directory: readonly DirectoryEntryResponse[], current: UserProfile): PersonOption[] {
  const seen = new Set<string>();
  const rows: PersonOption[] = [];
  for (const entry of directory) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    rows.push(fromDirectory(entry));
  }
  if (!seen.has(current.id)) rows.unshift(fromProfile(current));
  return rows;
}

export function personById(people: readonly PersonOption[], id: string | null | undefined): PersonOption | undefined {
  if (!id) return undefined;
  return people.find((person) => person.id === id);
}

export function personName(people: readonly PersonOption[], id: string | null | undefined): string {
  if (!id) return 'Unassigned';
  return personById(people, id)?.name ?? 'Unknown user';
}

export function avatarProfile(person: PersonOption): UserProfile {
  return {
    id: person.id,
    name: person.name,
    initials: getInitials(person.name, (person.email[0] ?? '?').toUpperCase()),
    role: person.jobTitle || person.orgRole,
    orgRole: person.orgRole,
    departmentId: '',
    departmentName: '',
    email: person.email,
    timezone: '',
    workingHours: '',
    status: 'available',
    avatarColor: 'bg-muted',
  };
}
