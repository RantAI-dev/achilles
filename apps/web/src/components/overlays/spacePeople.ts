import type { DirectoryEntryResponse } from '../../api/clients/contacts';
import { getInitials } from '../../lib/initials';
import type { UserProfile } from '../../types/achilles';

/**
 * Everyone a Space member picker may offer: the directory once it has loaded, the context
 * users before that. Nobody is filtered out here — who may hold a Space row is the server's
 * rule, and the screen shows its refusal instead of hiding the person.
 */
export function spacePeopleCandidates(
  directory: readonly DirectoryEntryResponse[] | undefined,
  contextUsers: readonly UserProfile[]
): UserProfile[] {
  if (directory === undefined) return [...contextUsers];
  const contextById = new Map(contextUsers.map((u) => [u.id, u]));
  return directory.map((entry) => {
    const existing = contextById.get(entry.id);
    if (existing) return { ...existing, name: entry.displayName, email: entry.email };
    return {
      id: entry.id,
      name: entry.displayName,
      initials: getInitials(entry.displayName, (Array.from(entry.email.trim())[0] ?? '?').toUpperCase()),
      email: entry.email,
      orgRole: entry.role,
      role: entry.role,
      departmentId: '',
      departmentName: '',
      timezone: 'UTC',
      workingHours: '',
      status: 'available',
      avatarColor: '#64748B',
    } as UserProfile;
  });
}
