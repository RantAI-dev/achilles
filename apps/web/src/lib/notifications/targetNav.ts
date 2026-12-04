import type { NotificationView } from '../../components/notifications/types';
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
 */
export function openNotificationTarget(
  n: Pick<NotificationView, 'isRestricted' | 'target'>,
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
    return true;
  }
  const mod = DIRECT_TARGET_MODULES[n.target.type];
  if (!mod) return false;
  navigateToEntity(mod, n.target.id);
  return true;
}
