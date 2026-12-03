import { useEffect } from 'react';
import { useAccess } from '../api/AccessProvider';
import { useDirectory } from '../api/queries/useContacts';
import { useTeams } from '../api/queries/useTeams';
import { useAchilles } from './AchillesContext';

/**
 * Keeps context `users` and `teams` aligned with the migrated directory/teams endpoints so
 * unmigrated modules reading `useAchilles()` stay consistent without duplicating query calls.
 */
export function DirectorySyncBridge(): null {
  const { canAccess } = useAccess();
  const { currentUser, applyDirectory } = useAchilles();
  const canReadContacts = canAccess('contacts');
  const canReadTeams = canReadContacts && currentUser.orgRole !== 'guest';

  const directoryQuery = useDirectory({ enabled: canReadContacts });
  const teamsQuery = useTeams({ enabled: canReadTeams });

  useEffect(() => {
    if (!directoryQuery.data) return;
    applyDirectory(directoryQuery.data, canReadTeams ? teamsQuery.data : undefined);
  }, [directoryQuery.data, teamsQuery.data, canReadTeams, applyDirectory]);

  return null;
}
