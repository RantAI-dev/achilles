import type { NotificationView } from '../../components/notifications/types';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import { chatNav } from '../../modules/chat/state/chatNav';
import { setActiveMeetingId } from '../../modules/meetings/state/meetingsNav';
import { askForComment } from '../../modules/workspace/docs/comments/openPlace';
import { requestOpenWorkItem } from '../../modules/tasks/workShell/workNavStore';
import type { ModuleId } from '../../types/achilles';

const DIRECT_TARGET_MODULES: Readonly<Record<string, ModuleId>> = {
  task: 'tasks',
  tasks: 'tasks',
  workspace: 'workspace',
  approval: 'approvals',
  approvals: 'approvals',
  meeting: 'meetings',
  meetings: 'meetings',
  mail: 'mail',
  agent: 'agents',
  agents: 'agents',
  calendar: 'calendar',
  contacts: 'contacts',
};

export function targetConversationId(n: Pick<NotificationView, 'target'>): string | null {
  if (!n.target) return null;
  if (n.target.type === 'conversation') return n.target.id;
  if (n.target.type === 'message') return n.target.parentId;
  return null;
}

/**
 * Returns whether an incoming notification frame should trigger a toast: never for silent or
 * restricted items, and never when the user is actively viewing that conversation in Chat.
 */
export function shouldToastNotification(
  n: Pick<NotificationView, 'isSilent' | 'isRestricted' | 'target'>,
  activeConversationId: string | null
): boolean {
  if (n.isSilent || n.isRestricted) return false;
  const convId = targetConversationId(n);
  if (convId !== null && activeConversationId === convId) return false;
  return true;
}

/**
 * Navigates to the notification's target entity. Restricted or targetless items open nothing.
 * A thread reply opens its conversation with the thread open; a reaction opens the conversation,
 * which is as close to the message as the chat module's external navigation reaches.
 */
export function openNotificationTarget(
  n: Pick<NotificationView, 'isRestricted' | 'target' | 'kind'>,
  navigateToEntity: (module: ModuleId, entityId?: string) => void
): boolean {
  if (n.isRestricted || !n.target) return false;
  if (n.target.type === 'conversation') {
    navigateToEntity('chat', n.target.id);
    return true;
  }
  if (n.target.type === 'message') {
    if (!n.target.parentId) return false;
    navigateToEntity('chat', n.target.parentId);
    // navigateToEntity resets the open thread when it activates the conversation, so the
    // thread must be opened after it.
    if (n.kind === 'chat_thread_reply') {
      chatNav.setOpenThread(n.target.id);
    }
    return true;
  }
  if (n.target.type === 'meeting') {
    // The meetings list may not hold the id yet (only the first page is cached), so the active id is set first.
    setActiveMeetingId(n.target.id);
    navigateToEntity('meetings');
    return true;
  }
  if (n.target.type === 'asset') {
    navigateToEntity('workspace', n.target.id);
    return true;
  }
  // A comment's target is the document, its parent; the editor takes up the thread once it is open.
  if (n.target.type === 'doc_comment') {
    if (!n.target.parentId) return false;
    askForComment(n.target.parentId, n.target.id);
    navigateToEntity('workspace', n.target.parentId);
    return true;
  }
  if (n.target.type === 'calendar_event') {
    // The Calendar reads the focus on mount, so the store is set before the module opens.
    useCalendarUiStore.getState().focusCalendarEvent(n.target.id, n.target.parentId);
    navigateToEntity('calendar');
    return true;
  }
  if (n.target.type === 'work_item') {
    requestOpenWorkItem(n.target.id);
    navigateToEntity('tasks');
    return true;
  }
  const mod = DIRECT_TARGET_MODULES[n.target.type];
  if (!mod) return false;
  navigateToEntity(mod, n.target.id);
  return true;
}
