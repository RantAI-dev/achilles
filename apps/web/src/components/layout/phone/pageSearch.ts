import { openChatSearch, useChatSearchOpen } from '../../../modules/chat/state/chatSearchState';
import { openContactsSearch, useContactsSearchOpen } from '../../../modules/contacts/contactsSearchState';
import { openMailSearch, useMailSearchOpen } from '../../../modules/mail/mailSearchState';
import type { ModuleId } from '../../../types/achilles';

/** Pages the Search button at the top searches itself, as in Gmail and WhatsApp. Elsewhere it opens the app-wide search. */
export const PAGE_SEARCH: Partial<Record<ModuleId, { label: string; open: () => void }>> = {
  mail: { label: 'Search mail', open: openMailSearch },
  chat: { label: 'Search chats', open: openChatSearch },
  contacts: { label: 'Search contacts', open: openContactsSearch },
};

export function usePageSearchOpen(): boolean {
  const mail = useMailSearchOpen();
  const chat = useChatSearchOpen();
  const contacts = useContactsSearchOpen();
  return mail || chat || contacts;
}
