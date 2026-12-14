import { useCallback, useMemo } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import type { MeetingResponse } from '../../../api/clients/meetings';
import { useMeetingsList } from '../../../api/queries/useMeetings';
import type { MeetingRecord } from '../../../types/achilles';
import { describeMeeting } from './meetingPresentation';
import { getMeetingNotes } from './meetingNotes';
import { setActiveMeetingId as setNavActiveMeetingId } from './meetingsNav';

export function mapMeetingToRecord(m: MeetingResponse, currentUserId: string): MeetingRecord {
  const notes = getMeetingNotes(m.id);
  const status: MeetingRecord['status'] =
    m.status === 'live' ? 'live' : m.status === 'idle' ? 'upcoming' : 'recorded';
  // Past and Expired keep the upcoming record status; only the label changes, so lists are unchanged.
  const presentation = describeMeeting(m);
  const timeLabel =
    m.status === 'live'
      ? 'Live Now'
      : m.status === 'ended'
        ? 'Ended'
        : presentation.label === 'Past' || presentation.label === 'Expired'
          ? presentation.label
          : 'Scheduled';

  return {
    id: m.id,
    title: m.title,
    status,
    timeLabel,
    hostId: m.hostId,
    // The list endpoint returns only the caller's meetings, so the caller is always a participant.
    participantIds: [currentUserId],
    duration: '',
    linkedAssetId: notes?.linkedAssetId,
    projectId: notes?.projectId,
    transcript: notes?.transcript ?? [],
    executiveSummary: notes?.executiveSummary ?? '',
    keyDecisions: notes?.keyDecisions ?? [],
    actionItems: notes?.actionItems ?? [],
  };
}

export interface MeetingsCalendarBridge {
  meetings: MeetingRecord[];
  setActiveMeetingId: (id: string) => void;
  createMeeting: (input: {
    title: string;
    status: 'live' | 'upcoming';
    timeLabel: string;
    participantIds: string[];
    agendaNotes?: string;
    addToCalendar?: boolean;
    date?: string;
    dayIndex?: number;
    startHour?: number;
  }) => MeetingRecord | null;
}

export function useMeetingsCalendarBridge(currentUserId: string): MeetingsCalendarBridge {
  const { canAccess } = useAccess();
  const { data } = useMeetingsList({ enabled: canAccess('meetings') });

  const meetings = useMemo(
    () => (data ?? []).map((m) => mapMeetingToRecord(m, currentUserId)),
    [data, currentUserId]
  );

  const setActiveMeetingId = useCallback((id: string) => {
    setNavActiveMeetingId(id);
  }, []);

  // Calendar passes the caller inside attendeeIds, which POST /v1/meetings refuses, and a meeting
  // the event cannot link to would be an orphan; W3-4 and W3-4w replace this path.
  const createMeeting = useCallback(() => null, []);

  return { meetings, setActiveMeetingId, createMeeting };
}
