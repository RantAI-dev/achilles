import { useCallback, useMemo, useRef, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { AppRuntime } from '../api/runtime';
import { broadcastLogout, desktopAlerts } from '../lib/notifications/desktopAlerts';
// Loaded with the session, so sign-out forgets the Drive's resume records even if it never opened.
import '../modules/workspace/uploads/resumeRecords';
import { runBeforeSignOut } from '../store/beforeSignOut';
import { resetAllStores } from '../store/resetRegistry';
import { logout } from './authApi';
import { LegacyEditorTextCleared } from './clearLegacyEditorText';
import { ME_QUERY_KEY } from './queryClient';
import { SessionContext, type MeResponse, type Session } from './SessionContext';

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

  /** The sign-out under way: a press while it runs ends with it and sends no second logout. */
  const running = useRef<Promise<void> | null>(null);

  const leave = useCallback(async () => {
    // This tab's OS alerts go now, and every other tab closes its own through the presence bus,
    // before any session state clears so the user id is still known.
    desktopAlerts.closeAllFor(me.user.id);
    broadcastLogout(me.user.id);
    // What needs the session is sent now. Null means nothing does, and the click is not held up.
    const sending = runBeforeSignOut();
    if (sending) await sending;
    try {
      await logout(runtime.router.auth);
    } catch {
      // Client state must still clear and leave the workspace even if the logout call fails.
    } finally {
      resetAllStores();
      queryClient.removeQueries({ queryKey: ME_QUERY_KEY });
      navigate('/login');
    }
  }, [me, runtime, queryClient, navigate]);

  const signOut = useCallback(async () => {
    if (!running.current) {
      // Dropped however it ends, so that a later press starts anew.
      running.current = leave().finally(() => (running.current = null));
    }
    return running.current;
  }, [leave]);

  const value = useMemo<Session>(() => ({ me, signOut }), [me, signOut]);

  return (
    <SessionContext.Provider value={value}>
      <LegacyEditorTextCleared userId={me.user.id} demo={runtime.config?.mode === 'demo'}>
        {children}
      </LegacyEditorTextCleared>
    </SessionContext.Provider>
  );
}
