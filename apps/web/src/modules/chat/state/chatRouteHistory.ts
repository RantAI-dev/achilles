import { buildAppRoute } from '../../../lib/routing';
import { chatNav } from './chatNav';

/** The bare chat list. A room is `/chat/<encoded id>`. */
export const CHAT_LIST_PATH = '/chat';

/**
 * Marks a room entry. `fromList` is true when the entry before it was the bare list, so the in-room
 * close button may go back to that entry instead of adding one.
 */
export interface ChatRoomHistoryState {
  achillesChat: 'room';
  fromList: boolean;
}

export function chatRoomPath(conversationId: string | null): string {
  return buildAppRoute('prototype', 'chat', 'requirements', conversationId);
}

/** The state for a history entry about to be written at `targetPath`; read the current path first. */
export function historyStateFor(targetPath: string): ChatRoomHistoryState | null {
  if (!targetPath.startsWith(`${CHAT_LIST_PATH}/`)) return null;
  return { achillesChat: 'room', fromList: window.location.pathname === CHAT_LIST_PATH };
}

/**
 * The in-room close button. Goes back to the list entry when the room was opened from it, so the
 * history does not grow. Otherwise it replaces the room entry with the list.
 */
export function closeChatRoom(): void {
  const state = window.history.state as Partial<ChatRoomHistoryState> | null;
  if (state?.achillesChat === 'room' && state.fromList === true && window.history.length > 1) {
    // history.back() lands on our /chat entry. The popstate handler in useChatRouteSync then clears the room.
    window.history.back();
    return;
  }
  chatNav.setActiveConversationId(null);
}
