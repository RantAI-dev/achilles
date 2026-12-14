import { createFlagStore } from '../../../lib/flagStore';

/**
 * Whether the phone shows the chat search field. The Search button at the top searches chats while the chat
 * list is open, as it searches mail in Mail, so the list starts at its filters.
 */
const search = createFlagStore();
/** Wraps the field, so the Search button can return to it when it is already open. */
export const CHAT_SEARCH_ID = 'chat-search';

export const setChatSearchOpen = search.set;
export const useChatSearchOpen = search.use;

/** Does nothing while the field is closed or Chat is not the open page. */
function focusChatSearch(): void {
  document.getElementById(CHAT_SEARCH_ID)?.querySelector('input')?.focus();
}

export function openChatSearch(): void {
  search.set(true);
  focusChatSearch();
}
