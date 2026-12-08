import { useSession } from '../auth/SessionContext';
import { useAchilles } from './AchillesContext';

/** The person the app acts as, with their role in the organization. */
export interface ActingCaller {
  id: string;
  isGuest: boolean;
}

/**
 * Door 1's persona switch changes `currentUser` and leaves the first demo sign-in in the session's
 * `me`, so the demo follows `currentUser`. On the server the session is the truth: `currentUser` can
 * still be a fallback row before the directory loads.
 */
export function useActingCaller(): ActingCaller {
  const { me } = useSession();
  const { currentUser, isDemoMode } = useAchilles();
  if (isDemoMode || !me) return { id: currentUser.id, isGuest: currentUser.orgRole === 'guest' };
  return { id: me.user.id, isGuest: me.organization.role === 'guest' };
}
