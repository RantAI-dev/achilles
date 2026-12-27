import { ArrowRightLeft, AtSign, Bell, MessageSquare, UserCheck, type LucideIcon } from 'lucide-react';
import type { ActorView, NotificationView } from '../../components/notifications/types';
import { readablePreview } from '../voiceMessage';

export interface NotificationDescription {
  title: string;
  body: string | null;
}

const KIND_ICONS: Readonly<Record<string, LucideIcon>> = {
  work_assigned: UserCheck,
  work_mention: AtSign,
  work_comment: MessageSquare,
  work_status: ArrowRightLeft,
};

/** Returns a kind-specific icon when one is defined (e.g. Work item events), otherwise null. */
export function notificationKindIcon(kind: string): LucideIcon | null {
  return KIND_ICONS[kind] ?? null;
}

/** Returns the icon for a notification kind, falling back to `Bell`. */
export function notificationIcon(kind: string): LucideIcon {
  return KIND_ICONS[kind] ?? Bell;
}

/**
 * Build the human-readable title and preview body for a notification row or toast.
 */
export function describeNotification(
  n: NotificationView,
  actor: ActorView | null
): NotificationDescription {
  if (n.isRestricted) {
    return {
      title: 'You no longer have access to this item',
      body: null,
    };
  }

  const name = actor?.name?.trim() || 'Someone';

  let title: string;
  switch (n.kind) {
    case 'chat_dm':
      title = n.count > 1 ? `${name} sent you ${n.count} messages` : `${name} sent you a message`;
      break;
    case 'chat_mention':
      title = `${name} mentioned you`;
      break;
    case 'chat_buzz':
      title = `${name} buzzed you`;
      break;
    case 'chat_thread_reply':
      title = n.count > 1 ? `${n.count} new replies in a thread` : `${name} replied in a thread`;
      break;
    case 'chat_quote_reply':
      title = `${name} replied to your message`;
      break;
    case 'chat_reaction':
      title = `${name} reacted to your message`;
      break;
    // The title does not say audio or video: the notification carries no media kind. The body is the
    // server's preview, shown as it is.
    case 'call_missed':
      title = `Missed call from ${name}`;
      break;
    case 'meeting_invited':
      title = `${name} invited you to a meeting`;
      break;
    case 'calendar_rsvp':
      title = `${name} responded to your event`;
      break;
    case 'calendar_time_proposed':
      title = `${name} proposed a new time`;
      break;
    case 'calendar_reminder':
      title = 'Upcoming event';
      break;
    case 'workspace_share':
      title = `${name} shared a file with you`;
      break;
    case 'docs_comment_mention':
      title = `${name} mentioned you in a comment`;
      break;
    case 'docs_comment_reply':
      title = `${name} replied in a comment thread`;
      break;
    // The body is the document's title: the server groups these per document and person.
    case 'docs_mention':
      title = `${name} mentioned you in a document`;
      break;
    case 'work_assigned':
      title = `${name} assigned you a work item`;
      break;
    case 'work_mention':
      title = `${name} mentioned you on a work item`;
      break;
    case 'work_comment':
      title = n.count > 1 ? `${n.count} new comments on a work item` : `${name} commented on a work item`;
      break;
    case 'work_status':
      title = `${name} changed the status of a work item`;
      break;
    default:
      title = `${name} sent you a notification`;
      break;
  }

  return {
    title,
    body: n.preview && readablePreview(n.preview),
  };
}
