import { useEffect, useState } from 'react';
import { useChatNav } from '../../../modules/chat/state/chatNav';
import { useAchilles } from '../../../store/AchillesContext';

const TEXT_INPUTS = new Set(['', 'text', 'search', 'email', 'url', 'tel', 'number', 'password']);

/** Whether this element brings up the on-screen keyboard when focused. */
export function isTextEntry(el: Element | null): boolean {
  if (!el || !el.isConnected) return false;
  if (el instanceof HTMLTextAreaElement) return !el.readOnly;
  if (el instanceof HTMLInputElement) return TEXT_INPUTS.has(el.getAttribute('type') ?? '') && !el.readOnly;
  return el instanceof HTMLElement && el.isContentEditable;
}

/**
 * True while the user is writing on a phone: inside a chat conversation, while composing mail, or
 * while a text field has focus (the on-screen keyboard is up). The tab bar and the Copilot button
 * step aside then, as in Slack and Teams, so neither covers a composer or its send button.
 */
export function usePhoneComposing(): boolean {
  const { activeModule, composeMailOpen } = useAchilles();
  const { activeConversationId } = useChatNav();
  const [typing, setTyping] = useState(() => typeof document !== 'undefined' && isTextEntry(document.activeElement));

  useEffect(() => {
    const sync = () => setTyping(isTextEntry(document.activeElement));
    // focusout fires before focus lands on the next field, so read the new focus a frame later.
    const onOut = () => requestAnimationFrame(sync);
    document.addEventListener('focusin', sync);
    document.addEventListener('focusout', onOut);
    return () => {
      document.removeEventListener('focusin', sync);
      document.removeEventListener('focusout', onOut);
    };
  }, []);

  // Removing a focused field fires no focusout in WebKit, and on iOS tapping a button does not move
  // focus, so leaving a conversation or sending mail can strand `typing`. Read focus again when the
  // screen changes, and while a field has focus, whenever it leaves the page.
  useEffect(() => {
    setTyping(isTextEntry(document.activeElement));
  }, [activeModule, activeConversationId, composeMailOpen]);

  useEffect(() => {
    if (!typing) return;
    const field = document.activeElement;
    const observer = new MutationObserver(() => {
      if (!field?.isConnected) setTyping(isTextEntry(document.activeElement));
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [typing]);

  const inConversation = activeModule === 'chat' && Boolean(activeConversationId);
  return typing || inConversation || composeMailOpen;
}
