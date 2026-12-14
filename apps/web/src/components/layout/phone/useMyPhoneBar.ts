import { useAchilles } from '../../../store/AchillesContext';
import { DEFAULT_RAIL_ORDER } from '../railItems';
import type { ModuleId } from '../../../types/achilles';
import { useAppUnread } from '../useAppUnread';
import { useShellModules } from '../useShellModules';
import { usePhoneBar } from './phoneBarPrefs';

/** The phone bar of the signed-in user; everything that draws or edits the bar reads this one. */
export function useMyPhoneBar() {
  const { currentUser } = useAchilles();
  const shellModules = useShellModules();
  return usePhoneBar(currentUser.id, DEFAULT_RAIL_ORDER.filter((id) => shellModules.includes(id)));
}

/** Unread messages in hidden apps: the dot on the menu button, and the count on every row that leads to them. */
export function useHiddenUnread(): number {
  const { hidden } = useMyPhoneBar();
  const getUnread = useAppUnread();
  return [...hidden].reduce((sum, id) => sum + getUnread(id), 0);
}

/** Opens an app of the bar. */
export function useOpenBarItem(): (id: ModuleId) => void {
  const { setActiveModule, setAppMode, setHomeInConversation } = useAchilles();
  return (id) => {
    setAppMode('prototype');
    setActiveModule(id);
    if (id === 'home') setHomeInConversation(false);
  };
}
