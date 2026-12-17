import { createFlagStore } from '../../lib/flagStore';

/**
 * Whether the phone shows the contacts search field. On a phone the Search button at the top searches
 * contacts while Contacts is open, as it does in Mail and Chat, so the header row has no search of its own.
 */
const search = createFlagStore();

export const setContactsSearchOpen = search.set;
export const useContactsSearchOpen = search.use;
/** Wraps the field, so the Search button can return to it when it is already open. */
export const CONTACTS_SEARCH_ID = 'contacts-search';

/** Does nothing while the field is closed or Contacts is not the open page. */
function focusContactsSearch(): void {
  document.getElementById(CONTACTS_SEARCH_ID)?.querySelector('input')?.focus();
}

export function openContactsSearch(): void {
  search.set(true);
  focusContactsSearch();
}
