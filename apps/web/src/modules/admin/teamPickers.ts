import { getInitials } from '../../lib/initials';
import type { DirectoryEntryResponse } from '../../api/clients/contacts';
import type { TeamMemberResponse } from '../../api/clients/teams';
import type { OrgRole, UserProfile } from '../../types/achilles';

function computeInitials(displayName: string, email: string): string {
  return getInitials(displayName, (Array.from(email.trim())[0] ?? '?').toUpperCase());
}

function toPickerProfile(
  entry: { id: string; displayName: string; email: string; role?: OrgRole },
  contextById: ReadonlyMap<string, UserProfile>
): UserProfile {
  const existing = contextById.get(entry.id);
  if (existing) {
    return {
      ...existing,
      name: entry.displayName,
      email: entry.email,
      ...(entry.role ? { orgRole: entry.role } : {}),
    };
  }
  const role = entry.role ?? 'member';
  return {
    id: entry.id,
    name: entry.displayName,
    initials: computeInitials(entry.displayName, entry.email),
    email: entry.email,
    orgRole: role,
    role,
    departmentId: '',
    departmentName: '',
    timezone: 'UTC',
    workingHours: '',
    status: 'available',
    avatarColor: '#64748B',
  };
}

/**
 * Builds Team Lead and Team Member picker lists: once the directory has loaded, lists only active
 * non-guest directory members, plus current team members from `useTeamMembers` (so invited members
 * still appear in the team dialog). Falls back to non-guest context users before directory loads.
 */
export function buildTeamPickerCandidates(
  directory: readonly DirectoryEntryResponse[] | undefined,
  contextUsers: readonly UserProfile[],
  teamMembers?: readonly TeamMemberResponse[],
  currentLeadId?: string
): { leadCandidates: UserProfile[]; memberCandidates: UserProfile[] } {
  const contextById = new Map(contextUsers.map((u) => [u.id, u]));

  if (directory === undefined) {
    const base = contextUsers.filter((u) => u.orgRole !== 'guest');
    const seen = new Set(base.map((u) => u.id));
    const members = [...base];
    for (const tm of teamMembers ?? []) {
      if (seen.has(tm.userId)) continue;
      seen.add(tm.userId);
      const ctxUser = contextById.get(tm.userId);
      if (ctxUser?.orgRole === 'guest') continue;
      members.push(
        toPickerProfile(
          { id: tm.userId, displayName: tm.displayName, email: tm.email, role: ctxUser?.orgRole },
          contextById
        )
      );
    }
    return { leadCandidates: base, memberCandidates: members };
  }

  const activeNonGuests = directory
    .filter((entry) => entry.role !== 'guest')
    .map((entry) => toPickerProfile(entry, contextById));

  const seen = new Set(activeNonGuests.map((u) => u.id));
  const memberCandidates = [...activeNonGuests];
  const leadCandidates = [...activeNonGuests];

  for (const tm of teamMembers ?? []) {
    if (seen.has(tm.userId)) continue;
    seen.add(tm.userId);
    const ctxUser = contextById.get(tm.userId);
    if (ctxUser?.orgRole === 'guest') continue;
    const profile = toPickerProfile(
      { id: tm.userId, displayName: tm.displayName, email: tm.email, role: ctxUser?.orgRole },
      contextById
    );
    memberCandidates.push(profile);
    if (currentLeadId && tm.userId === currentLeadId) {
      leadCandidates.push(profile);
    }
  }

  if (currentLeadId && !leadCandidates.some((u) => u.id === currentLeadId)) {
    const ctxLead = contextById.get(currentLeadId);
    if (ctxLead && ctxLead.orgRole !== 'guest') {
      leadCandidates.push(ctxLead);
    }
  }

  return { leadCandidates, memberCandidates };
}

/** The lead picker's option labels: name, plus the person's role line when they have one. */
export function leadSelectOptions(
  candidates: readonly UserProfile[],
): { value: string; label: string }[] {
  return candidates.map((u) => ({
    value: u.id,
    label: u.role ? `${u.name} · ${u.role}` : u.name,
  }));
}

/** The linked-default-Space picker's options, before it has loaded and after. */
export function defaultSpaceSelectOptions(
  spaces: readonly { id: string; name: string; visibility: string }[] | undefined,
  loadFailed: boolean,
  currentId: string | null,
): { value: string; label: string }[] {
  if (!spaces) {
    return [{ value: currentId ?? '__none__', label: loadFailed ? 'Spaces could not be loaded' : 'Loading Spaces…' }];
  }
  const options = spaces.map((s) => ({ value: s.id, label: `${s.name} (${s.visibility})` }));
  if (currentId && !spaces.some((s) => s.id === currentId)) {
    return [{ value: currentId, label: 'A Space you cannot see' }, ...options];
  }
  return [{ value: '__none__', label: 'None (No default Space)' }, ...options];
}

/** A team handle as typed: lowercase slug characters only, at most 24 of them. */
export function normalizeHandleInput(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .replace(/^@+/, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 24);
}
