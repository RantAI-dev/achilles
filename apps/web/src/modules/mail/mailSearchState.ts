import { createFlagStore } from '../../lib/flagStore';

/**
 * Whether the phone shows the mail search field. On a phone the Search tab searches mail
 * while Mail is open, as in Gmail, so the list has no search row of its own until it is asked for.
 */
const search = createFlagStore();

export const setMailSearchOpen = search.set;
/** Wraps the field, so the Search tab can return to it when the pill is already open. */
export const MAIL_SEARCH_ID = 'mail-search';

/** Does nothing while the field is closed or Mail is not the open page. */
export function focusMailSearch(): void {
  document.getElementById(MAIL_SEARCH_ID)?.querySelector('input')?.focus();
}

export function openMailSearch(): void {
  search.set(true);
  focusMailSearch();
}

export const useMailSearchOpen = search.use;
