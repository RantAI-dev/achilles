import { useAccess } from '../../../api/AccessProvider';
import { openMailSearch } from '../../../modules/mail/mailSearchState';
import { useAchilles } from '../../../store/AchillesContext';
import { DEFAULT_RAIL_ORDER } from '../railItems';
import type { BarItem } from '../railPrefs';
import { useAppUnread } from '../useAppUnread';
import { useShellModules } from '../useShellModules';
import { usePhoneBar } from './phoneBarPrefs';

/** Whether Mail is the open page: Search searches mail there, as Gmail's does. */
function useOnMail(): boolean {
  const { appMode, activeModule } = useAchilles();
  return appMode === 'prototype' && activeModule === 'mail';
}

/** The phone bar of the signed-in user; everything that draws or edits the bar reads this one. */
export function useMyPhoneBar() {
  const { currentUser } = useAchilles();
  const { canAccess } = useAccess();
  const shellModules = useShellModules();
  // Mail searches itself, so it needs no access to the app-wide search.
  const canSearch = useOnMail() || canAccess('search');
  return usePhoneBar(currentUser.id, DEFAULT_RAIL_ORDER.filter((id) => shellModules.includes(id)), canSearch);
}

/** Unread messages in hidden apps: the dot on the menu button, and the count on every row that leads to them. */
export function useHiddenUnread(): number {
  const { hidden } = useMyPhoneBar();
  const getUnread = useAppUnread();
  return [...hidden].reduce((sum, id) => sum + (id === 'search' ? 0 : getUnread(id)), 0);
}

/** Opens an entry of the bar: an app, or Search. */
export function useOpenBarItem(): (id: BarItem) => void {
  const { setActiveModule, setAppMode, setHomeInConversation, setSearchOpen } = useAchilles();
  const onMail = useOnMail();
  return (id) => {
    if (id === 'search') {
      if (onMail) openMailSearch();
      else setSearchOpen(true);
      return;
    }
    setAppMode('prototype');
    setActiveModule(id);
    if (id === 'home') setHomeInConversation(false);
  };
}
