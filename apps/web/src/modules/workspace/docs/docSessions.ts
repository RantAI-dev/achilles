// The document sync client of the runtime, and what the Drive tells it from outside the screen.
import { useCallback, useRef } from 'react';
import type { AppRuntime } from '../../../api/runtime';
import { useRuntime, type RuntimeHandle } from '../../../api/RuntimeProvider';
import type { DocSessions } from '../../../lib/docSync/sessions';
import type { RestoreOutcome } from '../../../lib/docSync/types';
import { useAchilles } from '../../../store/AchillesContext';

// The app hands its whole runtime to the provider; the handle's type names less of it.
type DocRuntime = RuntimeHandle & Partial<Pick<AppRuntime, 'loadDocSessions'>>;

export function useLoadDocSessions(): () => Promise<DocSessions> {
  const runtime = useRuntime() as DocRuntime;
  return useCallback(
    () => runtime.loadDocSessions?.() ?? Promise.reject(new Error('This runtime has no document sessions.')),
    [runtime],
  );
}

/**
 * What the history panel tells the open document about its own restore. The session is held until the
 * answer, so leaving the screen meanwhile does not lose it.
 */
export function useOwnRestore(file: { id: string; title: string } | undefined, live: boolean) {
  const load = useLoadDocSessions();
  const { currentUser } = useAchilles();
  const held = useRef<Promise<ReturnType<DocSessions['open']>>[]>([]);
  if (!live || !file) return {};
  return {
    onRestoreStarted() {
      const opened = load().then((sessions) => sessions.open(currentUser.id, file.id, file.title));
      held.current.push(opened);
      // A client that does not load has no editor to lock.
      opened.then(({ session }) => session.restoreStarted(), () => {});
    },
    onRestoreSettled(outcome: RestoreOutcome) {
      held.current.shift()?.then(
        ({ session, release }) => {
          session.restoreSettled(outcome);
          release();
        },
        () => {},
      );
    },
  };
}
