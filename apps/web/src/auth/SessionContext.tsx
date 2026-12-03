import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { AppRuntime } from '../api/runtime';
import type { components } from '../api/schema.gen';
import { resetAllStores } from '../store/resetRegistry';
import { logout } from './authApi';
import { ME_QUERY_KEY } from './queryClient';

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

  const signOut = useCallback(async () => {
    try {
      await logout(runtime.router.auth);
    } catch {
      // Client state must still clear and leave the workspace even if the logout call fails.
    } finally {
      resetAllStores();
      queryClient.removeQueries({ queryKey: ME_QUERY_KEY });
      navigate('/login');
    }
  }, [runtime, queryClient, navigate]);

  const value = useMemo<Session>(() => ({ me, signOut }), [me, signOut]);

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): Session {
  return useContext(SessionContext);
}
