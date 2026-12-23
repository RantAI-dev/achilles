import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { AppRuntime } from '../api/runtime';
import type { components } from '../api/schema.gen';
import { broadcastLogout, desktopAlerts } from '../lib/notifications/desktopAlerts';
import { resetAllStores } from '../store/resetRegistry';
import { logout } from './authApi';
import { ME_QUERY_KEY } from './queryClient';
import { OwnDocumentTextOnly, useSignOutQuestion } from './unsentDocumentText';

export type MeResponse = components['schemas']['MeResponse'];

export interface Session {
  /** The signed-in person from `/v1/auth/me`, or null outside a session gate. */
  me: MeResponse | null;
  /** Ends the session on the server, clears every store and goes to `/login`. */
  signOut(): Promise<void>;
}

const NO_SESSION: Session = { me: null, signOut: async () => {} };

export const SessionContext = createContext<Session>(NO_SESSION);

export function SessionProvider({
  me,
  runtime,
  navigate,
  children,
}: {
  me: MeResponse;
  runtime: AppRuntime;
  navigate: (to: string) => void;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  const { ask, question } = useSignOutQuestion(me.user.id, runtime);

  const signOut = useCallback(async () => {
    const answer = ask();
    // Only a sign-out with text to lose waits. Any other goes on within the click.
    if (answer && !(await answer)) return;
    // This tab's OS alerts go now, and every other tab closes its own through the presence bus,
    // before any session state clears so the user id is still known.
    desktopAlerts.closeAllFor(me.user.id);
    broadcastLogout(me.user.id);
    try {
      await logout(runtime.router.auth);
    } catch {
      // Client state must still clear and leave the workspace even if the logout call fails.
    } finally {
      resetAllStores();
      queryClient.removeQueries({ queryKey: ME_QUERY_KEY });
      navigate('/login');
    }
  }, [me, runtime, queryClient, navigate, ask]);

  const value = useMemo<Session>(() => ({ me, signOut }), [me, signOut]);

  return (
    <SessionContext.Provider value={value}>
      <OwnDocumentTextOnly userId={me.user.id} runtime={runtime}>
        {children}
      </OwnDocumentTextOnly>
      {question}
    </SessionContext.Provider>
  );
}

export function useSession(): Session {
  return useContext(SessionContext);
}
