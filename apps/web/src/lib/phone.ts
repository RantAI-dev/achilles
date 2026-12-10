import { useMediaQuery } from './useMediaQuery';

/**
 * Below Tailwind's `md`, where the app switches to the phone shell (tab bar, title bar, sheets).
 * 1024 px would also put iPads and narrow laptop windows on the phone shell, which have room for
 * the rail and the module menu, so the switch stays at the width the app already used for phones.
 */
export const PHONE_QUERY = '(max-width: 767px)';

export const useIsPhone = () => useMediaQuery(PHONE_QUERY);
