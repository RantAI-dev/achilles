// The document sync client of the runtime, and what the Drive tells it from outside the screen.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AssetResponse } from '../../../api/clients/workspace';
import type { AppRuntime } from '../../../api/runtime';
import { useWorkspaceQueryClient } from '../../../api/queries/workspaceKeys';
import { useRuntime, useSessionEpoch, type RuntimeHandle } from '../../../api/RuntimeProvider';
import type { DocSessions } from '../../../lib/docSync/sessions';
import type { DocOpenOptions, DocSession, RestoreOutcome } from '../../../lib/docSync/types';
import { useAchilles } from '../../../store/AchillesContext';
import { invalidateAssetRead } from '../drive/useAssetRecheck';

// The app hands its whole runtime to the provider; the handle's type names less of it.
type DocRuntime = RuntimeHandle & Partial<Pick<AppRuntime, 'loadDocSessions'>>;

export function useLoadDocSessions(): () => Promise<DocSessions> {
  const runtime = useRuntime() as DocRuntime;
  return useCallback(
    () => runtime.loadDocSessions?.() ?? Promise.reject(new Error('This runtime has no document sessions.')),
    [runtime],
  );
}

/** The socket hears of a changed right first. The file's header has its rights from its own read. */
function useRightsReread(session: DocSession | null, assetId: string): void {
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();
  useEffect(() => {
    if (!session) return;
    let known = session.getSnapshot().role;
    return session.subscribe(() => {
      // No role between two joins is not a change, so the last known one is kept.
      const { role } = session.getSnapshot();
      if (role === null || role === known) return;
      if (known !== null) void invalidateAssetRead(queryClient, epoch, assetId);
      known = role;
    });
  }, [session, assetId, queryClient, epoch]);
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
  useRightsReread(current?.session ?? null, assetId);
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
 * answer, so leaving the screen meanwhile does not lose it. A client that arrives for another document,
 * person or door than the restore was started for opens nothing: opening can delete stored text.
 */
export function useOwnRestore(
  file: { id: string; title: string; kind?: AssetResponse['kind'] } | undefined,
  live: boolean,
) {
  const load = useLoadDocSessions();
  const { currentUser } = useAchilles();
  const held = useRef<{ id: string; opened: Promise<ReturnType<DocSessions['open']> | null> }[]>([]);
  /** A new one for each document, person and door; null once the screen has gone. */
  const scope = useRef<object | null>(null);
  useEffect(() => {
    scope.current = {};
    return () => {
      scope.current = null;
    };
  }, [file?.id, currentUser.id, live]);
  if (!live || !file) return {};
  const open = async () => {
    const at = scope.current;
    // Loaded only for its kind: a reader brings yjs.
    const sheet = file.kind === 'sheet' ? await import('../sheets/live/sheetSessions') : null;
    const slide = file.kind === 'slide' ? await import('../slides/live/slideSessions') : null;
    const sessions = await load();
    if (!at || at !== scope.current) return null;
    return sessions.open(currentUser.id, file.id, file.title, sheet?.sheetOpenOptions(file.id) ?? slide?.slideOpenOptions);
  };
  return {
    onRestoreStarted() {
      const opened = open();
      held.current.push({ id: file.id, opened });
      // A client that does not load has no editor to lock.
      opened.then((doc) => doc?.session.restoreStarted(), () => {});
    },
    onRestoreSettled(outcome: RestoreOutcome) {
      // Restores of two documents may be answered in the other order.
      const own = held.current.findIndex(({ id }) => id === file.id);
      if (own < 0) return;
      held.current.splice(own, 1)[0].opened.then(
        (doc) => {
          doc?.session.restoreSettled(outcome);
          doc?.release();
        },
        () => {},
      );
    },
  };
}
