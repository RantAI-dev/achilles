import { useConversations } from '../../modules/chat/state/useChat';
import { useAchilles } from '../../store/AchillesContext';
import type { ModuleId } from '../../types/achilles';

/**
 * Unread messages per app, for the rail and the phone tab bar. Only messages earn a badge; open
 * tasks and approvals are counted in their module menu.
 */
export function useAppUnread(): (id: ModuleId) => number {
  const { unreadMailCount } = useAchilles();
  const { data: conversations = [] } = useConversations();
  const unreadChatCount = conversations.reduce((sum, c) => sum + c.unreadCount, 0);
  return (id) => {
    if (id === 'chat') return unreadChatCount;
    if (id === 'mail') return unreadMailCount;
    return 0;
  };
}
