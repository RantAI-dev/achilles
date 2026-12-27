import { useLayoutEffect, useRef } from 'react';
import { setDemoWorkVisibilityChecker } from '../lib/demoWorkVisibility';
import { visibleWorkItems } from '../modules/tasks/workShell/workVisibility';
import type { TaskItem, TaskProject, Team, UserProfile } from '../types/achilles';

/** The session, person and module on screen now, for work that outlives the screen that started it. */
export interface LiveSession {
  epoch: number;
  userId: string;
  activeModule: string | null;
}

export interface LiveWorkSnapshot {
  tasks: readonly TaskItem[];
  projects: readonly TaskProject[];
  teams: readonly Team[];
  users: readonly UserProfile[];
}

let live: LiveSession = { epoch: 0, userId: '', activeModule: null };

export function getLiveSession(): LiveSession {
  return live;
}

/** Written by the provider that is always mounted; gone with it, so a late answer finds nobody. */
export function useLiveSessionWriter(
  epoch: number,
  userId: string,
  activeModule: string | null,
  work?: LiveWorkSnapshot,
): void {
  const workRef = useRef<LiveWorkSnapshot | undefined>(work);
  workRef.current = work;

  useLayoutEffect(() => {
    live = { epoch, userId, activeModule };
  }, [epoch, userId, activeModule]);
  useLayoutEffect(
    () => () => {
      live = { epoch: -1, userId: '', activeModule: null };
    },
    []
  );
  useLayoutEffect(() => {
    if (!workRef.current) return;
    setDemoWorkVisibilityChecker((itemId, targetUserId) => {
      const snap = workRef.current;
      if (!snap) return false;
      const user = snap.users.find((u) => u.id === targetUserId);
      const item = snap.tasks.find((t) => t.id === itemId);
      if (!user || !item) return false;
      return visibleWorkItems(user, [item], snap.projects, snap.teams).length > 0;
    });
    return () => setDemoWorkVisibilityChecker(null);
  }, []);
}
