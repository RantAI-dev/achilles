import { useCallback } from 'react';
import { useAccess } from '../../api/AccessProvider';
import { useAchilles } from '../../store/AchillesContext';
import { useServerNavigation } from './serverWork/navigation';
import type { ContextKey } from './workTeams/contract';
import { useWorkTeams } from './workTeams/useWorkTeams';

/**
 * The single focus/scope setter shared by every screen so Work focus (server or demo)
 * and `activeProjectScope` always move together.
 */
export function useWorkFocusSetter() {
  const access = useAccess();
  const app = useAchilles();
  const serverNav = useServerNavigation();
  const workTeams = useWorkTeams();
  const serverEnabled = access.route('tasks') === 'api';

  const setFocus = useCallback(
    (key: ContextKey | null) => {
      if (serverEnabled) {
        serverNav.setFocus(key);
      } else if (workTeams.enabled) {
        workTeams.setFocus(key);
      } else {
        const projectId = key?.startsWith('project:') ? key.slice('project:'.length) : null;
        app.setActiveProjectScope(projectId);
      }
    },
    [serverEnabled, serverNav, workTeams, app],
  );

  const setProjectScope = useCallback(
    (projectId: string | null) => {
      setFocus(projectId ? (`project:${projectId}` as ContextKey) : null);
    },
    [setFocus],
  );

  return { setFocus, setProjectScope };
}
