import { useMeetingsList } from '../../../api/queries/useMeetings';
import { useChatNav } from '../../../modules/chat/state/chatNav';
import { useConversations } from '../../../modules/chat/state/useChat';
import { useMeetingsNav } from '../../../modules/meetings/state/meetingsNav';

/** Until the list is known an id counts as open, so a deep link does not flash the list first. */
const opens = (id: string | null, list: ReadonlyArray<{ id: string }> | undefined) =>
  id !== null && (list === undefined || list.some((item) => item.id === id));

/**
 * Whether a conversation or a meeting fills the phone. An id the user cannot see (a source link to a
 * channel they are not in) opens nothing, and would leave a page with no bars and no way back.
 */
export function usePhoneOpenItem(): { chatConversationOpen: boolean; meetingOpen: boolean } {
  const { activeConversationId } = useChatNav();
  const { activeMeetingId } = useMeetingsNav();
  const conversations = useConversations({ enabled: activeConversationId !== null }).data;
  const meetings = useMeetingsList({ enabled: activeMeetingId !== null }).data;
  return {
    chatConversationOpen: opens(activeConversationId, conversations),
    meetingOpen: opens(activeMeetingId, meetings),
  };
}
