import { isApiError } from '../../../api/errors';

export interface MeetingChatSendErrorInfo {
  reason: string;
  canRetry: boolean;
  shouldRefreshDetail: boolean;
}

/** Maps a failed meeting message POST error to user-facing copy, retryability, and detail-refresh flag. */
export function mapMeetingChatSendError(err: unknown): MeetingChatSendErrorInfo {
  if (!isApiError(err)) {
    return {
      reason: 'Not sent. Check your connection.',
      canRetry: true,
      shouldRefreshDetail: false,
    };
  }

  const shouldRefreshDetail = err.status === 409 || err.status === 404;

  // http.ts uses code `unavailable` for network failures (status 0) as well as 503.
  if (err.status === 0) {
    return {
      reason: 'Not sent. Check your connection.',
      canRetry: true,
      shouldRefreshDetail: false,
    };
  }

  if (err.status === 503) {
    return {
      reason: 'Meetings are not available right now.',
      canRetry: true,
      shouldRefreshDetail,
    };
  }

  switch (err.code) {
    case 'meeting_chat_disabled':
      return { reason: 'The host turned off chat.', canRetry: true, shouldRefreshDetail };
    case 'meeting_not_live':
      return { reason: 'The meeting is not running.', canRetry: true, shouldRefreshDetail };
    case 'meeting_ended':
      return { reason: 'The meeting has ended.', canRetry: true, shouldRefreshDetail };
    case 'meeting_not_admitted':
      return { reason: 'The host has not let you in yet.', canRetry: true, shouldRefreshDetail };
    case 'meeting_rejected':
      return {
        reason: 'The host removed you or did not let you in.',
        canRetry: true,
        shouldRefreshDetail,
      };
    case 'not_found':
      return { reason: 'You are no longer in this meeting.', canRetry: true, shouldRefreshDetail };
    case 'conflict':
      return {
        reason: 'This message could not be sent. Remove it and write it again.',
        canRetry: false,
        shouldRefreshDetail,
      };
    case 'invalid_request': {
      const firstMessage = err.fieldErrors.find((f) => f.message.length > 0)?.message;
      return {
        reason: firstMessage ?? 'This message could not be sent.',
        canRetry: false,
        shouldRefreshDetail,
      };
    }
    default:
      return {
        reason: 'Not sent. Check your connection.',
        canRetry: true,
        shouldRefreshDetail,
      };
  }
}
