import { useChatNav } from '../../modules/chat/state/chatNav';
import { useDocumentVisible } from '../../modules/chat/state/useDocumentVisible';
import { useUiStore } from '../../store/uiStore';

/**
 * The chat conversation this window is viewing, or null outside the Chat module, in docs mode, or
 * while the tab is hidden. Used to keep live notification toasts from firing for the conversation
 * already on screen.
 */
export function useViewedConversation(): () => string | null {
  const { activeConversationId } = useChatNav();
  const activeModule = useUiStore((s) => s.activeModule);
  const appMode = useUiStore((s) => s.appMode);
  const documentVisible = useDocumentVisible();
  return () =>
    appMode === 'prototype' && activeModule === 'chat' && documentVisible
      ? activeConversationId
      : null;
}
