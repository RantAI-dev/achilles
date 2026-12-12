import { createFlagStore } from '../../lib/flagStore';

/**
 * Whether the phone shows the mail search field. On a phone the floating search button searches
 * mail while Mail is open, as in Gmail, so the list has no search row of its own until it is asked for.
 */
const search = createFlagStore();

export const setMailSearchOpen = search.set;
export const useMailSearchOpen = search.use;
