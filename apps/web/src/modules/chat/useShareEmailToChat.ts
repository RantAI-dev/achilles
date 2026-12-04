import { useCallback } from 'react';
import type { EmailMessage } from '../../types/achilles';
import { useAchilles } from '../../store/AchillesContext';
import { conversationDisplayName } from './chatHelpers';
import { chatNav } from './state/chatNav';
import { useChatActions, useConversations } from './state/useChat';

export function useShareEmailToChat(enabled: boolean) {
  const { setActiveModule, setAppMode, showToast } = useAchilles();
  const { data: conversations = [] } = useConversations({ enabled });
  const chatActions = useChatActions();

  return useCallback(
    async (target: EmailMessage | undefined) => {
      if (!target) return;
      const dest =
        conversations.find((c) => c.kind === 'channel' && !/general/i.test(c.name ?? '')) ??
        conversations.find((c) => c.kind === 'channel') ??
        conversations[0];
      if (!dest) {
        showToast(
          'No accessible channel',
          'You do not have a shared channel to post this email to.',
          'info'
        );
        return;
      }
      const body = `Forwarded from Mail — **${target.subject}** (${target.fromName} <${target.fromEmail}>):\n"${target.preview}"`;
      const sent = await chatActions.send(dest.id, body);
      if (!sent) {
        showToast('Share failed', 'Could not post email to chat.', 'info');
        return;
      }
      chatNav.setActiveConversationId(dest.id);
      setAppMode('prototype');
      setActiveModule('chat');
      const label =
        dest.kind === 'channel' ? `#${conversationDisplayName(dest)}` : conversationDisplayName(dest);
      showToast(`Shared to ${label}`, 'Email context posted for team discussion.', 'success');
    },
    [conversations, chatActions, setAppMode, setActiveModule, showToast]
  );
}
