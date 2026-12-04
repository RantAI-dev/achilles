import { useMemo } from 'react';
import { useDepartments } from '../../api/queries/useDepartments';
import { useDirectory } from '../../api/queries/useContacts';
import type { PersonItem } from '../../components/profile/PeopleCommandItems';
import { useAchilles } from '../../store/AchillesContext';
import { departmentPath } from './departmentTree';

/** Everyone in the directory except the caller, shaped for the people search. */
export function useContactsPeople(): PersonItem[] {
  const { currentUser } = useAchilles();
  const { data: directory = [] } = useDirectory();
  // Guests are refused departments (403), so they never ask.
  const { data: departments = [] } = useDepartments({ enabled: currentUser.orgRole !== 'guest' });

  return useMemo(
    () =>
      directory
        .filter((entry) => entry.id !== currentUser.id)
        .map((entry) => ({
          id: entry.id,
          name: entry.displayName,
          role: entry.jobTitle,
          departmentName: departmentPath(departments, entry.departmentId).join(' › '),
          email: entry.email,
        })),
    [directory, departments, currentUser.id]
  );
}
