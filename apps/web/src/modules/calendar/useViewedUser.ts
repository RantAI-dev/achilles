import { useEffect } from 'react';
import { useDirectoryEntry } from '../../api/queries/useContacts';
import { useCalendarUiStore } from '../../store/calendarUiStore';

export interface ViewedUser {
  /** The person whose free/busy the Calendar overlays; null when none, for guests, and for the caller. */
  id: string | null;
  /** The name for the header chip; null until the directory has the person. */
  name: string | null;
  clear: () => void;
}

/**
 * The person the profile card's "View Calendar" opened. Guests never load free/busy, so for them
 * the id stays null. A month view switches to week when a person is opened, because only day and
 * week views overlay free/busy.
 */
export function useViewedUser(options: { callerId: string; isGuest: boolean }): ViewedUser {
  const storedId = useCalendarUiStore((s) => s.viewedUserId);
  const clear = useCalendarUiStore((s) => s.clearViewedUser);
  const id = storedId !== null && !options.isGuest && storedId !== options.callerId ? storedId : null;
  const entry = useDirectoryEntry(id);

  useEffect(() => {
    if (id === null) return;
    const ui = useCalendarUiStore.getState();
    if (ui.viewMode === 'month') ui.setViewMode('week');
  }, [id]);

  return { id, name: entry?.displayName ?? null, clear };
}
