import { useMediaQuery } from './useMediaQuery';

/**
 * Below Tailwind's `md`, where the app switches to the phone shell (tab bar, title bar, sheets).
 * 1024 px would also put iPads and narrow laptop windows on the phone shell, which have room for
 * the rail and the module menu, so the switch stays at the width the app already used for phones.
 */
// Same edge as Tailwind v4's `max-md` (`width < 48rem`), so a fractional width such as 767.5 px
// cannot fall between the two and hide both layouts.
export const PHONE_QUERY = '(width < 48rem)';

export const useIsPhone = () => useMediaQuery(PHONE_QUERY);
