import { afterEach, describe, expect, it } from 'bun:test';
import type { MeetingDetail, MeetingResponse } from '../../../api/clients/meetings';
import { detailPollConfig, detailPollMs } from '../state/detailPoll';
import { formatMeetingStatusLabel } from '../state/statusLabel';
import { resetAllStores } from '../../../store/resetRegistry';
import { mapMeetingToRecord } from '../state/calendarBridge';
import {
  getMeetingNotes,
  isMeetingActionPushed,
  markMeetingActionPushed,
  seedMeetingNotes,
  usePushedMeetingActions,
} from '../state/meetingNotes';
import { disconnectOutcome, joinNotice, mapJoinErrorToPhase } from '../state/useMeetingSession';
import {
  getMeetingsNavSnapshot,
  setActiveMeetingId,
  setCreateDialogOpen,
} from '../state/meetingsNav';

afterEach(() => {
  resetAllStores();
});

describe('meetingsNav', () => {
  it('updates activeMeetingId and createDialogOpen and resets on resetAllStores', () => {
    expect(getMeetingsNavSnapshot()).toEqual({
      activeMeetingId: null,
      createDialogOpen: false,
    });

    setActiveMeetingId('mtg-1');
    setCreateDialogOpen(true);
    expect(getMeetingsNavSnapshot()).toEqual({
      activeMeetingId: 'mtg-1',
      createDialogOpen: true,
    });

    resetAllStores();
    expect(getMeetingsNavSnapshot()).toEqual({
      activeMeetingId: null,
      createDialogOpen: false,
    });
  });
});

describe('calendarBridge mapping and meetingNotes', () => {
  const baseMeeting: MeetingResponse = {
    id: 'mtg-map-1',
    kind: 'scheduled',
    status: 'idle',
    title: 'Design Sync',
    hostId: 'user-host',
    isLobbyEnabled: false,
    isLocked: false,
    calendarEventId: null,
    conversationId: null,
    startedAt: null,
    endedAt: null,
    endReason: null,
    createdAt: '2026-11-11T08:00:00.000Z',
    updatedAt: '2026-11-11T08:00:00.000Z',
  };

  it('maps idle, live, and ended statuses and sets participantIds to the caller', () => {
    const upcoming = mapMeetingToRecord({ ...baseMeeting, status: 'idle' }, 'user-caller');
    expect(upcoming.status).toBe('upcoming');
    expect(upcoming.participantIds).toEqual(['user-caller']);

    const live = mapMeetingToRecord({ ...baseMeeting, status: 'live' }, 'user-caller');
    expect(live.status).toBe('live');
    expect(live.participantIds).toEqual(['user-caller']);

    const recorded = mapMeetingToRecord({ ...baseMeeting, status: 'ended' }, 'user-caller');
    expect(recorded.status).toBe('recorded');
    expect(recorded.participantIds).toEqual(['user-caller']);
  });

  it('merges seeded notes into mapped records and resets pushed actions', () => {
    seedMeetingNotes([
      {
        id: 'mtg-map-1',
        title: 'Design Sync',
        status: 'upcoming',
        timeLabel: 'Today',
        hostId: 'user-host',
        participantIds: ['user-host'],
        duration: '30m',
        linkedAssetId: 'asset-1',
        projectId: 'proj-1',
        executiveSummary: 'Align on Q4 layout.',
        keyDecisions: ['Ship dark stage'],
        transcript: [
          { id: 't-1', speakerId: 'user-host', timestamp: '00:01', text: 'Welcome everyone.' },
        ],
        actionItems: [
          {
            id: 'act-1',
            title: 'Finalize tokens',
            assigneeId: 'user-host',
            dueDate: '2026-11-12',
          },
        ],
      },
    ]);

    const notes = getMeetingNotes('mtg-map-1');
    expect(notes?.executiveSummary).toBe('Align on Q4 layout.');
    expect(notes?.keyDecisions).toEqual(['Ship dark stage']);
    expect(notes?.actionItems).toHaveLength(1);

    const mapped = mapMeetingToRecord(baseMeeting, 'user-caller');
    expect(mapped.executiveSummary).toBe('Align on Q4 layout.');
    expect(mapped.linkedAssetId).toBe('asset-1');
    expect(mapped.projectId).toBe('proj-1');

    markMeetingActionPushed('mtg-map-1', 'act-1');
    expect(typeof usePushedMeetingActions).toBe('function');
    const pushed = new Set<string>(['mtg-map-1:act-1']);
    expect(isMeetingActionPushed(pushed, 'mtg-map-1', 'act-1')).toBe(true);

    resetAllStores();
    expect(getMeetingNotes('mtg-map-1')?.executiveSummary).toBe('Align on Q4 layout.');
  });
});

describe('detailPollMs', () => {
  const detail = (status: 'idle' | 'live' | 'ended', isLobbyEnabled = false) =>
    ({ status, isLobbyEnabled }) as unknown as MeetingDetail;

  it('polls fast while waiting and for a host with the lobby on', () => {
    expect(detailPollMs(detail('live'), 'waiting', false)).toBe(detailPollConfig.fastMs);
    expect(detailPollMs(detail('idle', true), 'idle', true)).toBe(detailPollConfig.fastMs);
  });

  it('refreshes presence for everyone on the stage, not only the host', () => {
    expect(detailPollMs(detail('live'), 'connected', false)).toBe(detailPollConfig.slowMs);
    expect(detailPollMs(detail('live'), 'idle', true)).toBe(detailPollConfig.slowMs);
  });

  it('stops once the meeting has ended or nobody needs fresh data', () => {
    expect(detailPollMs(detail('ended', true), 'connected', true)).toBe(false);
    expect(detailPollMs(detail('live'), 'idle', false)).toBe(false);
  });
});

describe('mapJoinErrorToPhase', () => {
  it('maps each join error to its view', () => {
    expect(mapJoinErrorToPhase('meeting_locked')).toBe('locked');
    expect(mapJoinErrorToPhase('meeting_ended')).toBe('ended');
    expect(mapJoinErrorToPhase('meeting_rejected')).toBe('not_admitted');
    // A join for a meeting that is gone returns to the pre-join view.
    expect(mapJoinErrorToPhase('not_found')).toBe('idle');
    expect(mapJoinErrorToPhase('meeting_not_admitted')).toBe('waiting');
    expect(mapJoinErrorToPhase('something_else')).toBeNull();
    expect(mapJoinErrorToPhase('meeting_occurrence_cancelled')).toBeNull();
  });
});

describe('formatMeetingStatusLabel', () => {
  it('labels the lifecycle states', () => {
    expect(formatMeetingStatusLabel({ status: 'idle', endReason: null })).toBe('Not started');
    expect(formatMeetingStatusLabel({ status: 'live', endReason: null })).toBe('Live');
  });

  it('names the end reason after Ended', () => {
    expect(formatMeetingStatusLabel({ status: 'ended', endReason: 'empty' })).toBe(
      'Ended · Everyone left'
    );
    expect(formatMeetingStatusLabel({ status: 'ended', endReason: 'max_duration' })).toBe(
      'Ended · Reached 12 hours'
    );
    expect(formatMeetingStatusLabel({ status: 'ended', endReason: 'host_ended' })).toBe(
      'Ended · Ended by host'
    );
    expect(formatMeetingStatusLabel({ status: 'ended', endReason: 'event_cancelled' })).toBe(
      'Ended · Event cancelled'
    );
    expect(formatMeetingStatusLabel({ status: 'ended', endReason: null })).toBe('Ended');
  });
});

describe('joinNotice', () => {
  const local = (micOn: boolean, cameraOn: boolean) => ({
    identity: 'p1', userId: 'u1', isLocal: true, micOn, cameraOn, screenSharing: false, isSpeaking: false, handRaised: false,
  });

  it('is null when every requested device started', () => {
    expect(joinNotice({ micOn: true, cameraOn: true }, [local(true, true)])).toBeNull();
    expect(joinNotice({ micOn: false, cameraOn: false }, [local(false, false)])).toBeNull();
  });

  it('names each requested device that did not start', () => {
    expect(joinNotice({ micOn: true, cameraOn: true }, [local(true, false)])).toBe(
      'Your camera could not start, so you joined with it off.'
    );
    expect(joinNotice({ micOn: true, cameraOn: true }, [local(false, false)])).toBe(
      'Your microphone and camera could not start, so you joined with them off.'
    );
  });
});

describe('disconnectOutcome', () => {
  it('maps each reason to the view the user lands on', () => {
    expect(disconnectOutcome('removed')).toEqual({ phase: 'removed', message: null });
    expect(disconnectOutcome('room_closed')).toEqual({ phase: 'ended', message: null });
    expect(disconnectOutcome('left')).toEqual({ phase: 'idle', message: null });
  });

  it('returns to the join view with a notice when the connection drops', () => {
    for (const reason of ['network', 'unknown'] as const) {
      expect(disconnectOutcome(reason)).toEqual({
        phase: 'idle',
        message: 'You lost the connection to the meeting. Join again to continue.',
      });
    }
  });
});
