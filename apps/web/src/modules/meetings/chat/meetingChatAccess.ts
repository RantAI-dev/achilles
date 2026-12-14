import type { MeetingDetail } from '../../../api/clients/meetings';

export type AdmissionState = MeetingDetail['participants'][number]['admissionState'] | null;

export type MeetingChatComposerMode = 'hidden' | 'readonly' | 'open';

export interface MeetingChatAccess {
  canRead: boolean;
  composer: MeetingChatComposerMode;
  canSend: boolean;
  notice: string | null;
  showTurnOnChat: boolean;
}

export const NO_MEETING_CHAT_ACCESS: MeetingChatAccess = {
  canRead: false,
  composer: 'hidden',
  canSend: false,
  notice: null,
  showTurnOnChat: false,
};

type AccessMeeting = Pick<MeetingDetail, 'status' | 'hostId' | 'isChatEnabled' | 'participants' | 'scheduleState'>;

/** Evaluates who may read and write in meeting chat (first match wins). */
export function getMeetingChatAccess(
  meeting: AccessMeeting,
  currentUserId: string
): MeetingChatAccess {
  const participant = meeting.participants.find((p) => p.userId === currentUserId);
  if (!participant || participant.admissionState === 'rejected') {
    return {
      canRead: false,
      composer: 'hidden',
      canSend: false,
      notice: "You can't read this chat because the host removed you or did not let you in.",
      showTurnOnChat: false,
    };
  }

  if (meeting.status === 'ended') {
    return {
      canRead: true,
      composer: 'hidden',
      canSend: false,
      notice: 'This meeting has ended. You can still read the chat.',
      showTurnOnChat: false,
    };
  }

  if (meeting.status === 'idle') {
    return {
      canRead: true,
      composer: 'hidden',
      canSend: false,
      notice:
        meeting.scheduleState === 'expired'
          ? 'This meeting link has expired. You can still read the chat.'
          : 'The meeting is not running. You can write when it starts.',
      showTurnOnChat: false,
    };
  }

  const isHost = participant.role === 'host' || meeting.hostId === currentUserId;
  if (!isHost && (participant.admissionState === 'pending' || participant.admissionState === 'waiting')) {
    return {
      canRead: true,
      composer: 'hidden',
      canSend: false,
      notice: 'You can write when the host lets you in.',
      showTurnOnChat: false,
    };
  }

  if (!isHost && !meeting.isChatEnabled) {
    return {
      canRead: true,
      composer: 'readonly',
      canSend: false,
      notice: 'The host turned off chat.',
      showTurnOnChat: false,
    };
  }

  const hostWithChatOff = isHost && !meeting.isChatEnabled;
  return {
    canRead: true,
    composer: 'open',
    canSend: true,
    notice: hostWithChatOff ? 'Chat is off for everyone else.' : null,
    showTurnOnChat: hostWithChatOff,
  };
}
