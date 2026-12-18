import { createFlagStore } from '../../lib/flagStore';

/** Whether the phone shows a contact's profile full screen, so the shell hides its title bar and tab bar. */
const page = createFlagStore();

export const setContactsPageOpen = page.set;
export const useContactsPageOpen = page.use;
