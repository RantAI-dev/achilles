import React, { useLayoutEffect, useRef } from 'react';
import { useMediaQuery } from '../../lib/useMediaQuery';
import type { ModuleId } from '../../types/achilles';

/** Below Tailwind's `md`, where the calendar's module menu floats over the page as a drawer. */
export const PHONE_QUERY = '(max-width: 767px)';

/**
 * On a phone the calendar opens with its module menu closed, because the drawer would cover the
 * whole view. Leaving the calendar puts back the open state it found: chat and meetings show their
 * list in the same menu slot on a phone, so a menu left closed would leave their page blank.
 * A layout effect, so the drawer never paints open first.
 */
export function useCalendarPhoneMenu(
  module: ModuleId | null,
  sidebarOpen: boolean,
  setSidebarOpen: (open: boolean) => void
): boolean {
  const isPhone = useMediaQuery(PHONE_QUERY);
  const restoreTo = useRef<boolean | null>(null);
  const onPhoneCalendar = module === 'calendar' && isPhone;
  useLayoutEffect(() => {
    if (onPhoneCalendar && restoreTo.current === null) {
      restoreTo.current = sidebarOpen;
      setSidebarOpen(false);
    } else if (!onPhoneCalendar && restoreTo.current !== null) {
      setSidebarOpen(restoreTo.current);
      restoreTo.current = null;
    }
    // Only entering or leaving the phone calendar decides; the user's own toggles in between stand.
  }, [onPhoneCalendar]);
  return onPhoneCalendar;
}

/** A tap outside the open phone drawer closes it, as in Google Calendar and Outlook on the web. */
export const CalendarPhoneScrim: React.FC<{ onClose: () => void }> = ({ onClose }) => (
  <button
    type="button"
    aria-label="Close module menu"
    tabIndex={-1}
    onClick={onClose}
    className="md:hidden absolute inset-0 z-30 bg-black/40 cursor-default"
  />
);
