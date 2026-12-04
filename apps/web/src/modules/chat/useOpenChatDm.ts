import { useCallback } from 'react';
import { useAchilles } from '../../store/AchillesContext';
import { chatNav } from './state/chatNav';
import { useOpenDm } from './state/useChat';

/** Opens (or creates) a DM or external DM conversation and navigates to Chat. */
export function useOpenChatDm() {
  const { setActiveModule, setAppMode, showToast } = useAchilles();
  const openDm = useOpenDm();

  return useCallback(
    async (userId: string, kind?: 'dm' | 'ext_dm') => {
      try {
        const conv = await openDm.mutateAsync(kind ? { userId, kind } : userId);
        chatNav.setActiveConversationId(conv.id);
        chatNav.closeDialog();
        setAppMode('prototype');
        setActiveModule('chat');
        return conv;
      } catch (err) {
        showToast(
          'Could not open direct message',
          err instanceof Error ? err.message : 'Please try again.',
          'info'
        );
        return null;
      }
    },
    [openDm, setActiveModule, setAppMode, showToast]
  );
}
