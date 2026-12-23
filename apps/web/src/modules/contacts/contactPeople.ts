import { useMemo } from 'react';
import { useAccess } from '../../api/AccessProvider';
import type { DirectoryEntryResponse } from '../../api/clients/contacts';
import { useDepartments } from '../../api/queries/useDepartments';
import { useDirectory } from '../../api/queries/useContacts';
import { useUserGroupMembers, useUserGroups } from '../../api/queries/useUserGroups';
import { useAchilles } from '../../store/AchillesContext';
import type { PresenceStatus, UserProfile } from '../../types/achilles';
import { useGuestCollaboratorIds } from '../chat/useGuestCollaboratorIds';
import { effectiveContactsTab } from './contactsAccess';
import { useContactsStore } from './contactsStore';
import { teamMemberIds } from './teamMembers';
import { useDepartmentPeopleCounts } from './useDepartmentPeopleCounts';

/** One row of a people list, from the directory or (for guests) from the shell's user list. */
export interface ContactPerson {
  id: string;
  name: string;
  title: string;
  email: string;
  /** The person's own department, not its parents: "Frontend", not "Engineering › Frontend". */
  departmentName: string;
  /** Presence from the shell; undefined when the shell does not know this person. */
  status?: PresenceStatus;
  /** From the directory; absent for a guest's list and for people who set none. */
  timeZone?: string | null;
  workingHours?: DirectoryEntryResponse['workingHours'];
}

export function matchesPerson(person: ContactPerson, search: string): boolean {
  const q = search.trim().toLowerCase();
  if (!q) return true;
  return [person.name, person.title, person.email, person.departmentName].some((v) => v.toLowerCase().includes(q));
}

export type PeopleScope =
  | { kind: 'everyone' }
  | { kind: 'department'; id: string; name: string }
  | { kind: 'team'; id: string; name: string }
  | { kind: 'group'; id: string; name: string };

export interface ScopedPeople {
  scope: PeopleScope | null;
  people: ContactPerson[];
  loading: boolean;
  failed: boolean;
}

/**
 * The people of the list the sidebar picked: everyone, a department with its sub-departments, a
 * team, or a user group. Sorted by name. Guests and callers without the directory get the shell's
 * user list instead (a guest sees only the people they share work with).
 */
export function useScopedPeople(): ScopedPeople {
  const { currentUser, users, teams, contactsTab } = useAchilles();
  const { canAccess } = useAccess();
  const isGuest = currentUser.orgRole === 'guest';
  const tab = effectiveContactsTab(contactsTab, isGuest, canAccess);
  const showDepartments = !isGuest && canAccess('contacts.departments');
  const directoryQuery = useDirectory({ enabled: !isGuest && canAccess('contacts') });
  const directory = directoryQuery.data;
  const { data: departments = [] } = useDepartments({ enabled: showDepartments });
  const { subtreeIdsById } = useDepartmentPeopleCounts(departments, directory ?? []);
  const { data: groups = [], isLoading: groupsLoading } = useUserGroups({ enabled: tab === 'groups' });
  const { selectedDepartmentId, selectedTeamId, selectedGroupId } = useContactsStore();
  const groupId = tab === 'groups' ? (selectedGroupId ?? groups[0]?.id ?? null) : null;
  const groupMembers = useUserGroupMembers(groupId);
  const guestCollaboratorIds = useGuestCollaboratorIds();

  return useMemo(() => {
    const userById = new Map(users.map((u) => [u.id, u] as const));
    const deptName = new Map(departments.map((d) => [d.id, d.name] as const));
    const fromEntry = (e: DirectoryEntryResponse): ContactPerson => ({
      id: e.id,
      name: e.displayName,
      title: e.jobTitle,
      email: e.email,
      departmentName: showDepartments && e.departmentId ? (deptName.get(e.departmentId) ?? '') : '',
      status: userById.get(e.id)?.status,
      timeZone: e.timeZone,
      workingHours: e.workingHours,
    });
    const fromUser = (u: UserProfile): ContactPerson => ({
      id: u.id,
      name: u.name,
      title: u.role,
      email: u.email,
      departmentName: !isGuest && showDepartments ? (u.departmentName ?? '') : '',
      status: u.status,
    });
    const byName = (a: ContactPerson, b: ContactPerson) => a.name.localeCompare(b.name);
    const entryById = new Map((directory ?? []).map((e) => [e.id, e] as const));
    const personById = (id: string): ContactPerson | null => {
      const entry = entryById.get(id);
      if (entry) return fromEntry(entry);
      const user = userById.get(id);
      return user ? fromUser(user) : null;
    };

    if (tab === 'teams') {
      const team = teams.find((t) => t.id === selectedTeamId) ?? teams[0];
      if (!team) return { scope: null, people: [], loading: false, failed: false };
      const people = teamMemberIds(team).map(personById).filter((p): p is ContactPerson => !!p);
      return { scope: { kind: 'team', id: team.id, name: team.name }, people: people.sort(byName), loading: false, failed: false };
    }

    if (tab === 'groups') {
      const group = groups.find((g) => g.id === groupId);
      // While the groups load there is no scope yet; say so, so the page does not flash "Everyone / No contacts yet.".
      if (!group) return { scope: null, people: [], loading: groupsLoading, failed: false };
      return {
        scope: { kind: 'group', id: group.id, name: group.name },
        people: (groupMembers.data ?? []).map(fromEntry).sort(byName),
        loading: groupMembers.isLoading,
        failed: groupMembers.isError,
      };
    }

    // Everyone, or one department. Without the directory, the shell's user list stands in.
    if (isGuest || !directory) {
      const people = users
        .filter((u) => u.orgRole !== 'guest' && (!guestCollaboratorIds || guestCollaboratorIds.has(u.id)))
        .map(fromUser)
        .sort(byName);
      const waiting = !isGuest && canAccess('contacts') && directoryQuery.isLoading;
      // A directory that failed still leaves the shell's list to show; only an empty one is an error.
      return { scope: { kind: 'everyone' }, people: waiting ? [] : people, loading: waiting, failed: directoryQuery.isError && people.length === 0 };
    }

    const subtree = selectedDepartmentId && showDepartments ? subtreeIdsById.get(selectedDepartmentId) : undefined;
    const dept = subtree ? departments.find((d) => d.id === selectedDepartmentId) : undefined;
    const entries = dept ? directory.filter((e) => e.departmentId && subtree!.has(e.departmentId)) : directory;
    return {
      scope: dept ? { kind: 'department', id: dept.id, name: dept.name } : { kind: 'everyone' },
      people: entries.map(fromEntry).sort(byName),
      loading: false,
      failed: false,
    };
  }, [
    users, departments, directory, directoryQuery.isLoading, directoryQuery.isError, showDepartments, isGuest, tab,
    teams, selectedTeamId, groups, groupsLoading, groupId, groupMembers.data, groupMembers.isLoading, groupMembers.isError,
    guestCollaboratorIds, selectedDepartmentId, subtreeIdsById, canAccess,
  ]);
}
