// Who is signed in, without any UI: stores and data hooks read this file. `SessionProvider` fills it.
import { createContext, useContext } from 'react';
import type { components } from '../api/schema.gen';

export type MeResponse = components['schemas']['MeResponse'];

export interface Session {
  /** The signed-in person from `/v1/auth/me`, or null outside a session gate. */
  me: MeResponse | null;
  /** Ends the session on the server, clears every store and goes to `/login`. */
  signOut(): Promise<void>;
}

const NO_SESSION: Session = { me: null, signOut: async () => {} };

export const SessionContext = createContext<Session>(NO_SESSION);

export function useSession(): Session {
  return useContext(SessionContext);
}
