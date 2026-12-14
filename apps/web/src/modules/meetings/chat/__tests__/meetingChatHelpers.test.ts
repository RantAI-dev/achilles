import { describe, expect, it } from 'bun:test';
import type { MeetingDetail, MeetingMessage } from '../../../../api/clients/meetings';
import { ApiError } from '../../../../api/errors';
import { getMeetingChatAccess } from '../meetingChatAccess';
import { mapMeetingChatSendError } from '../meetingChatErrors';
import {
  countCodePoints,
  formatMeetingChatCounter,
  groupMeetingMessages,
  sanitizeMeetingMessageBody,
} from '../meetingChatRows';

const HOST_ID = 'u-host';
const GUEST_ID = 'u-guest';
const PEER_ID = 'u-peer';

function makeMeeting(overrides: Partial<MeetingDetail> = {}): MeetingDetail {
  return {
    id: 'm-1',
    kind: 'instant',
    status: 'live',
    title: 'Weekly Sync',
    hostId: HOST_ID,
    calendarEventId: null,
    conversationId: null,
    isChatEnabled: true,
    isLobbyEnabled: false,
    isLocked: false,
    startedAt: '2036-06-15T09:00:00.000Z',
    endedAt: null,
    endReason: null,
    createdAt: '2036-06-15T08:50:00.000Z',
    updatedAt: '2036-06-15T09:00:00.000Z',
    participants: [
      {
        participantId: 'p-host',
        userId: HOST_ID,
        role: 'host',
        admissionState: 'admitted',
        isConnected: true,
      },
      {
        participantId: 'p-peer',
        userId: PEER_ID,
        role: 'participant',
        admissionState: 'admitted',
        isConnected: false,
      },
    ],
    ...overrides,
  };
}

function makeMsg(
  seq: number,
  overrides: Partial<MeetingMessage> = {}
): MeetingMessage {
  return {
    id: `msg-${seq}`,
    meetingId: 'm-1',
    sessionNumber: 1,
    seq,
    senderId: PEER_ID,
    body: `m${seq}`,
    createdAt: '2036-06-15T09:00:00.000Z',
    ...overrides,
  };
}

describe('meetingChatAccess (row by row, first match wins)', () => {
  it('blocks non-participant and rejected participant from reading and hides the box', () => {
    const nonPart = getMeetingChatAccess(makeMeeting({ status: 'ended' }), GUEST_ID);
    expect(nonPart).toEqual({
      canRead: false,
      composer: 'hidden',
      canSend: false,
      notice: "You can't read this chat because the host removed you or did not let you in.",
      showTurnOnChat: false,
    });

    const rejected = getMeetingChatAccess(
      makeMeeting({
        status: 'ended',
        participants: [
          {
            participantId: 'p-peer',
            userId: PEER_ID,
            role: 'participant',
            admissionState: 'rejected',
            isConnected: false,
          },
        ],
      }),
      PEER_ID
    );
    expect(rejected).toEqual(nonPart);
  });

  it('allows reading with hidden box when ended (even if switch is off)', () => {
    expect(getMeetingChatAccess(makeMeeting({ status: 'ended', isChatEnabled: false }), HOST_ID)).toEqual({
      canRead: true,
      composer: 'hidden',
      canSend: false,
      notice: 'This meeting has ended. You can still read the chat.',
      showTurnOnChat: false,
    });
  });

  it('allows reading with hidden box when idle (even if waiting or switch off)', () => {
    expect(
      getMeetingChatAccess(
        makeMeeting({
          status: 'idle',
          isChatEnabled: false,
          participants: [
            {
              participantId: 'p-peer',
              userId: PEER_ID,
              role: 'participant',
              admissionState: 'waiting',
              isConnected: false,
            },
          ],
        }),
        PEER_ID
      )
    ).toEqual({
      canRead: true,
      composer: 'hidden',
      canSend: false,
      notice: 'The meeting is not running. You can write when it starts.',
      showTurnOnChat: false,
    });
  });

  it('hides box for non-host pending or waiting even when chat switch is off', () => {
    for (const admissionState of ['pending', 'waiting'] as const) {
      expect(
        getMeetingChatAccess(
          makeMeeting({
            status: 'live',
            isChatEnabled: false,
            participants: [
              {
                participantId: 'p-peer',
                userId: PEER_ID,
                role: 'participant',
                admissionState,
                isConnected: false,
              },
            ],
          }),
          PEER_ID
        )
      ).toEqual({
        canRead: true,
        composer: 'hidden',
        canSend: false,
        notice: 'You can write when the host lets you in.',
        showTurnOnChat: false,
      });
    }
  });

  it('shows readonly box for admitted non-host when chat is turned off', () => {
    expect(getMeetingChatAccess(makeMeeting({ isChatEnabled: false }), PEER_ID)).toEqual({
      canRead: true,
      composer: 'readonly',
      canSend: false,
      notice: 'The host turned off chat.',
      showTurnOnChat: false,
    });
  });

  it('keeps box open for host when chat is off and offers Turn on button', () => {
    expect(getMeetingChatAccess(makeMeeting({ isChatEnabled: false }), HOST_ID)).toEqual({
      canRead: true,
      composer: 'open',
      canSend: true,
      notice: 'Chat is off for everyone else.',
      showTurnOnChat: true,
    });
  });

  it('allows admitted non-host to write while live even before pressing Join', () => {
    expect(getMeetingChatAccess(makeMeeting(), PEER_ID)).toEqual({
      canRead: true,
      composer: 'open',
      canSend: true,
      notice: null,
      showTurnOnChat: false,
    });
  });
});

describe('meetingChatErrors', () => {
  it('maps every contract error code, distinguishes status 0 from 503, and flags 409/404 detail refreshes', () => {
    expect(
      mapMeetingChatSendError(
        new ApiError({ status: 409, code: 'meeting_chat_disabled', message: 'raw' })
      )
    ).toEqual({ reason: 'The host turned off chat.', canRetry: true, shouldRefreshDetail: true });

    expect(
      mapMeetingChatSendError(new ApiError({ status: 409, code: 'meeting_not_live', message: 'raw' }))
    ).toEqual({ reason: 'The meeting is not running.', canRetry: true, shouldRefreshDetail: true });

    expect(
      mapMeetingChatSendError(new ApiError({ status: 409, code: 'meeting_ended', message: 'raw' }))
    ).toEqual({ reason: 'The meeting has ended.', canRetry: true, shouldRefreshDetail: true });

    expect(
      mapMeetingChatSendError(
        new ApiError({ status: 409, code: 'meeting_not_admitted', message: 'raw' })
      )
    ).toEqual({
      reason: 'The host has not let you in yet.',
      canRetry: true,
      shouldRefreshDetail: true,
    });

    expect(
      mapMeetingChatSendError(new ApiError({ status: 409, code: 'meeting_rejected', message: 'raw' }))
    ).toEqual({
      reason: 'The host removed you or did not let you in.',
      canRetry: true,
      shouldRefreshDetail: true,
    });

    expect(
      mapMeetingChatSendError(new ApiError({ status: 404, code: 'not_found', message: 'raw' }))
    ).toEqual({
      reason: 'You are no longer in this meeting.',
      canRetry: true,
      shouldRefreshDetail: true,
    });

    expect(
      mapMeetingChatSendError(new ApiError({ status: 409, code: 'conflict', message: 'raw' }))
    ).toEqual({
      reason: 'This message could not be sent. Remove it and write it again.',
      canRetry: false,
      shouldRefreshDetail: true,
    });

    expect(
      mapMeetingChatSendError(
        new ApiError({
          status: 400,
          code: 'invalid_request',
          message: 'raw',
          fieldErrors: [{ field: '/body', code: 'too_long', message: 'Body exceeds 4000 chars.' }],
        })
      )
    ).toEqual({
      reason: 'Body exceeds 4000 chars.',
      canRetry: false,
      shouldRefreshDetail: false,
    });

    expect(
      mapMeetingChatSendError(new ApiError({ status: 400, code: 'invalid_request', message: 'raw' }))
    ).toEqual({
      reason: 'This message could not be sent.',
      canRetry: false,
      shouldRefreshDetail: false,
    });

    expect(
      mapMeetingChatSendError(new ApiError({ status: 503, code: 'unavailable', message: 'raw' }))
    ).toEqual({
      reason: 'Meetings are not available right now.',
      canRetry: true,
      shouldRefreshDetail: false,
    });

    // http.ts gives network failures status 0 with code `unavailable`: must NOT say "Meetings are not available".
    expect(
      mapMeetingChatSendError(new ApiError({ status: 0, code: 'unavailable', message: 'raw' }))
    ).toEqual({
      reason: 'Not sent. Check your connection.',
      canRetry: true,
      shouldRefreshDetail: false,
    });

    expect(mapMeetingChatSendError(new Error('boom'))).toEqual({
      reason: 'Not sent. Check your connection.',
      canRetry: true,
      shouldRefreshDetail: false,
    });
  });
});

describe('meetingChatRows', () => {
  it('groups messages into session sections with local date labels and 5-minute sender runs', () => {
    const now = new Date('2036-06-15T12:00:00.000Z');
    // 2036-06-15T03:00Z is 2036-06-14 20:00 in America/Los_Angeles (UTC-7, Yesterday).
    const messages: MeetingMessage[] = [
      makeMsg(1, { sessionNumber: 1, senderId: PEER_ID, createdAt: '2036-06-15T03:00:00.000Z' }),
      makeMsg(2, { sessionNumber: 3, senderId: HOST_ID, createdAt: '2036-06-15T10:00:00.000Z' }),
      makeMsg(3, { sessionNumber: 3, senderId: HOST_ID, createdAt: '2036-06-15T10:05:00.000Z' }),
      makeMsg(4, { sessionNumber: 3, senderId: HOST_ID, createdAt: '2036-06-15T10:10:01.000Z' }),
      makeMsg(5, { sessionNumber: 3, senderId: PEER_ID, createdAt: '2036-06-15T10:11:00.000Z' }),
    ];

    const sections = groupMeetingMessages(messages, HOST_ID, 'America/Los_Angeles', now);
    expect(sections.map((s) => s.label)).toEqual(['Session 1 · Yesterday', 'Session 3 · Today']);
    expect(sections[0].runs).toHaveLength(1);
    expect(sections[0].runs[0].isSelf).toBe(false);

    expect(sections[1].runs).toHaveLength(3);
    expect(sections[1].runs[0]).toMatchObject({ senderId: HOST_ID, isSelf: true });
    expect(sections[1].runs[0].messages.map((m) => m.seq)).toEqual([2, 3]);
    expect(sections[1].runs[1].messages.map((m) => m.seq)).toEqual([4]);
    expect(sections[1].runs[2]).toMatchObject({ senderId: PEER_ID, isSelf: false });
  });

  it('sanitizes disallowed control characters while keeping newlines and tabs, and formats counters', () => {
    expect(sanitizeMeetingMessageBody('  hi\u0000\u0007\n\tthere\u001f  ')).toBe('hi\n\tthere');
    expect(countCodePoints('😀a')).toBe(2);
    expect(formatMeetingChatCounter(3799)).toBeNull();
    expect(formatMeetingChatCounter(3800)).toBe('3,800 / 4,000');
    expect(formatMeetingChatCounter(4012)).toBe('4,012 / 4,000');
  });
});
