import { useMemo } from 'react';
import { useAccess } from '../../api/AccessProvider';
import { canAccessAdminConsole } from '../../lib/permissions';
import { useAchilles } from '../../store/AchillesContext';
import type { ModuleId } from '../../types/achilles';

/** Visible shell modules in rail order, omitting `admin` unless the user can open Admin Console. */
export function useShellModules(): ModuleId[] {
  const { visibleModules } = useAccess();
  const { currentUser } = useAchilles();
  const canAdmin = canAccessAdminConsole(currentUser);

  return useMemo(
    () => (canAdmin ? visibleModules : visibleModules.filter((id) => id !== 'admin')),
    [visibleModules, canAdmin]
  );
}
