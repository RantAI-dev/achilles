import { useMemo } from 'react';
import { useAccess } from '../../api/AccessProvider';
import { getCollaboratorIdsForGuest } from '../../lib/permissions';
import { useAchilles } from '../../store/AchillesContext';
import { useChatPeerIds } from './state/useChat';

/** Returns visible collaborator user ids for an external guest, or null for internal members. */
export function useGuestCollaboratorIds(): Set<string> | null {
  const { currentUser, projects, spaces, teams } = useAchilles();
  const { canAccess } = useAccess();
  const isGuest = currentUser.orgRole === 'guest';
  const chatPeerIds = useChatPeerIds({ enabled: isGuest && canAccess('chat') });

  return useMemo(() => {
    if (!isGuest) return null;
    const ids = getCollaboratorIdsForGuest(currentUser, [], projects, spaces, teams);
    for (const id of chatPeerIds) ids.add(id);
    return ids;
  }, [isGuest, currentUser, projects, spaces, teams, chatPeerIds]);
}
