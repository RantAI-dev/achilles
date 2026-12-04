import { useCallback, useMemo } from 'react';
import { useAchilles } from '../../store/AchillesContext';
import type { ActorView } from '../notifications/types';

/** Maps workspace users to notification actor views for toasts and the panel. */
export function useNotificationActors(): (id: string) => ActorView | null {
  const { users } = useAchilles();

  const actorsById = useMemo(() => {
    const map = new Map<string, ActorView>();
    for (const u of users) {
      map.set(u.id, { name: u.name, avatarUrl: null });
    }
    return map;
  }, [users]);

  return useCallback((id: string) => actorsById.get(id) ?? null, [actorsById]);
}
