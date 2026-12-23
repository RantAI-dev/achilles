// The document sync client of the runtime, and what the Drive tells it from outside the screen.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AssetResponse } from '../../../api/clients/workspace';
import type { AppRuntime } from '../../../api/runtime';
import { useRuntime, type RuntimeHandle } from '../../../api/RuntimeProvider';
import type { DocSessions } from '../../../lib/docSync/sessions';
import type { DocOpenOptions, DocSession, RestoreOutcome } from '../../../lib/docSync/types';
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
 * The session of one open document or sheet, held while the screen shows it. `options` are those of
 * the moment of opening.
 */
export function useDocSession(userId: string, assetId: string, title: string, options?: DocOpenOptions) {
  const load = useLoadDocSessions();
  const [attempt, setAttempt] = useState(0);
  const [held, setHeld] = useState<{ userId: string; session: DocSession | null } | null>(null);
  useEffect(() => {
    let cancelled = false;
    let release: (() => void) | null = null;
    load().then(
      (sessions) => {
        if (cancelled) return;
        const opened = sessions.open(userId, assetId, title, options);
        release = opened.release;
        setHeld({ userId, session: opened.session });
      },
      () => !cancelled && setHeld({ userId, session: null }),
    );
    return () => {
      cancelled = true;
      release?.();
    };
    // The session keeps the title it was opened with, so a rename does not reopen it.
  }, [load, userId, assetId, attempt]);
  // One person's session is never drawn for the next one.
  const current = held?.userId === userId ? held : null;
  return {
    session: current?.session ?? null,
    failed: current !== null && current.session === null,
    retry: () => {
      setHeld(null);
      setAttempt((n) => n + 1);
    },
  };
}

/**
 * What the history panel tells the open document about its own restore. The session is held until the
 * answer, so leaving the screen meanwhile does not lose it.
 */
export function useOwnRestore(
  file: { id: string; title: string; kind?: AssetResponse['kind'] } | undefined,
  live: boolean,
) {
  const load = useLoadDocSessions();
  const { currentUser } = useAchilles();
  const held = useRef<Promise<ReturnType<DocSessions['open']>>[]>([]);
  if (!live || !file) return {};
  const open = async () => {
    // Loaded only for a sheet: its reader brings yjs.
    const sheet = file.kind === 'sheet' ? await import('../sheets/live/sheetSessions') : null;
    const sessions = await load();
    return sessions.open(currentUser.id, file.id, file.title, sheet?.sheetOpenOptions(file.id));
  };
  return {
    onRestoreStarted() {
      const opened = open();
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
