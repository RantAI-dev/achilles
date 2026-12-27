// What a person answers on a recording notice belongs to one visit to one meeting.
import type { MeetingDetail } from '../../../api/clients/meetings';
import { forgetRecordingConsents } from './recordingState';

/** From asking to join, or being let in, until whatever ends that: also when no media session came of it. */
export interface MeetingVisit {
  meetingId: string;
  /** A call is not recorded, so it has no answer to forget. */
  isCall: boolean;
}

/** The visit that a page is making now. Work that was started for another one is out of date. */
export interface CurrentVisit {
  current: MeetingVisit | null;
}

function forgetAnswers({ meetingId, isCall }: MeetingVisit): void {
  if (!isCall) forgetRecordingConsents(meetingId);
}

export function startVisit(visits: CurrentVisit, meeting: Pick<MeetingDetail, 'id' | 'kind'>): MeetingVisit {
  const visit = { meetingId: meeting.id, isCall: meeting.kind === 'call' };
  visits.current = visit;
  forgetAnswers(visit);
  return visit;
}

export function endVisit(visits: CurrentVisit): void {
  const visit = visits.current;
  visits.current = null;
  if (visit) forgetAnswers(visit);
}
