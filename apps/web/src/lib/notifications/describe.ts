import type { ActorView, NotificationView } from '../../components/notifications/types';
import { readablePreview } from '../voiceMessage';

export interface NotificationDescription {
  title: string;
  body: string | null;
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
    default:
      title = `${name} sent you a notification`;
      break;
  }

  return {
    title,
    body: n.preview && readablePreview(n.preview),
  };
}
