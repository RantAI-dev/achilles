import type { Access } from '../../../api/access';
import type { ResourceRef } from '../../../api/clients/work/resources';
import type { ModuleId } from '../../../types/achilles';
import type { AchillesContextValue } from '../../../store/types';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { chatNav } from '../../chat/state/chatNav';
import { requestChatMessageFocus } from '../../chat/state/chatMessageNav';
import { setActiveMeetingId } from '../../meetings/state/meetingsNav';
import { requestMeetingActionFocus } from '../../meetings/state/meetingActionFocus';

export interface SourceOpenTarget {
  module: ModuleId;
  kind: 'exact' | 'container' | 'unavailable';
  /** Button text / leading accessible name, e.g. "Open original" or "Open meeting". */
  label: string;
  /** Explains a container-only or unavailable target in the button title. */
  detail?: string;
  open?: () => void;
}

function hasPart(source: ResourceRef): boolean {
  return Boolean(source.partType || source.partId);
}

function chatTarget(app: Pick<AchillesContextValue, 'setActiveModule'>): SourceOpenTarget {
  return {
    module: 'chat',
    kind: 'exact',
    label: 'Open original',
    open: () => app.setActiveModule('chat'),
  };
}

/**
 * Resolves a Work resource reference to its owning module's real navigation target. Exact targets
 * use the module's target store (Chat message, Meetings action item, Calendar event, Workspace
 * asset); parts a module cannot target fall back to an accurately labelled container, and
 * references with no resolver are unavailable instead of pretending to open the exact source.
 */
export function resolveSourceOpenTarget(
  source: ResourceRef | null | undefined,
  app: Pick<AchillesContextValue, 'setActiveModule' | 'openWorkspaceAsset'>,
): SourceOpenTarget | null {
  if (!source) return null;
  switch (source.sourceModule) {
    case 'workspace': {
      const label =
        source.resourceType === 'base'
          ? 'Open base'
          : source.resourceType === 'file'
            ? 'Open file'
            : source.resourceType === 'sheet'
              ? 'Open sheet'
              : source.resourceType === 'slide'
                ? 'Open slide'
                : source.resourceType === 'form'
                  ? 'Open form'
                  : 'Open document';
      const open = () => app.openWorkspaceAsset(source.resourceId);
      if (!hasPart(source) && !source.revisionId) {
        return {
          module: 'workspace',
          kind: 'exact',
          label: 'Open original',
          open,
        };
      }
      return {
        module: 'workspace',
        kind: 'container',
        label,
        detail:
          'Opens the latest version in Workspace; the linked block, part or revision cannot be opened directly.',
        open,
      };
    }
    case 'chat': {
      if (source.resourceType === 'message') {
        return {
          module: 'chat',
          kind: 'unavailable',
          label: 'Open Chat',
          detail: 'The exact message has no conversation location in this reference.',
        };
      }
      const conversationId = source.resourceId;
      if (source.partType === 'message' && source.partId) {
        const open = () => {
          app.setActiveModule('chat');
          chatNav.setActiveConversationId(conversationId);
          requestChatMessageFocus(conversationId, source.partId!);
        };
        if (source.revisionId) {
          return {
            module: 'chat',
            kind: 'container',
            label: 'Open message',
            detail: 'Opens the current message; the linked revision cannot be opened directly.',
            open,
          };
        }
        return { ...chatTarget(app), open };
      }
      if (source.partType === 'thread' && source.partId) {
        return {
          ...chatTarget(app),
          open: () => {
            app.setActiveModule('chat');
            chatNav.setActiveConversationId(conversationId);
            chatNav.setOpenThread(source.partId!);
          },
        };
      }
      if (!hasPart(source)) {
        return {
          ...chatTarget(app),
          open: () => {
            app.setActiveModule('chat');
            chatNav.setActiveConversationId(conversationId);
          },
        };
      }
      return {
        module: 'chat',
        kind: 'container',
        label: 'Open conversation',
        detail: 'Opens the conversation; the linked part cannot be focused directly.',
        open: () => {
          app.setActiveModule('chat');
          chatNav.setActiveConversationId(conversationId);
        },
      };
    }
    case 'meetings': {
      const meetingId = source.resourceId;
      const openMeeting = () => {
        app.setActiveModule('meetings');
        setActiveMeetingId(meetingId);
      };
      if (source.partType === 'action_item' && source.partId) {
        const open = () => {
          app.setActiveModule('meetings');
          setActiveMeetingId(meetingId);
          requestMeetingActionFocus(meetingId, source.partId!);
        };
        if (source.revisionId) {
          return {
            module: 'meetings',
            kind: 'container',
            label: 'Open action item',
            detail: 'Opens the current action item; the linked revision cannot be opened directly.',
            open,
          };
        }
        return {
          module: 'meetings',
          kind: 'exact',
          label: 'Open original',
          open,
        };
      }
      if (!hasPart(source) && !source.revisionId) {
        return {
          module: 'meetings',
          kind: 'exact',
          label: 'Open original',
          open: openMeeting,
        };
      }
      return {
        module: 'meetings',
        kind: 'container',
        label: 'Open meeting',
        detail: 'Opens the meeting; the linked part or revision cannot be focused directly.',
        open: openMeeting,
      };
    }
    case 'calendar': {
      if (source.resourceType !== 'event') {
        return {
          module: 'calendar',
          kind: 'unavailable',
          label: 'Open Calendar',
          detail: 'This calendar reference has no exact event target.',
        };
      }
      const occurrenceId =
        source.partType === 'event' && source.partId ? source.partId : null;
      const eventId = occurrenceId ?? source.resourceId;
      const parentId = occurrenceId ? source.resourceId : null;
      const openEvent = () => {
        useCalendarUiStore.getState().focusCalendarEvent(eventId, parentId);
        app.setActiveModule('calendar');
      };
      if (source.revisionId || (hasPart(source) && source.partType !== 'event')) {
        return {
          module: 'calendar',
          kind: 'container',
          label: 'Open event',
          detail: 'Opens the current event; the linked part or revision cannot be opened directly.',
          open: openEvent,
        };
      }
      return {
        module: 'calendar',
        kind: 'exact',
        label: 'Open original',
        open: openEvent,
      };
    }
    case 'mail':
      return {
        module: 'mail',
        kind: 'container',
        label: 'Open Mail',
        detail: 'Opens Mail; the exact message target is not available.',
        open: () => app.setActiveModule('mail'),
      };
    case 'base':
      return {
        module: 'workspace',
        kind: 'unavailable',
        label: 'Open Base',
        detail: 'Base references have no exact Workspace target.',
      };
    default:
      return {
        module: 'workspace',
        kind: 'unavailable',
        label: 'Open resource',
        detail: 'This source has no navigation resolver.',
      };
  }
}

export function sourceModuleAccessible(
  target: SourceOpenTarget | null,
  access: Pick<Access, 'canAccess'>,
): boolean {
  return Boolean(target && access.canAccess(target.module));
}
