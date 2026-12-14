import type { MeetingResponse } from '../../../api/clients/meetings';

/** Decision 15 labels: lifecycle state plus, once ended, why the meeting ended. */
export function formatMeetingStatusLabel(
  meeting: Pick<MeetingResponse, 'status'> & {
    endReason?: MeetingResponse['endReason'];
    scheduleState?: MeetingResponse['scheduleState'];
  }
): string {
  if (meeting.status === 'idle') {
    if (meeting.scheduleState === 'expired') return 'Expired';
    if (meeting.scheduleState === 'grace') return 'Past';
    return 'Not started';
  }
  if (meeting.status === 'live') return 'Live';
  switch (meeting.endReason) {
    case 'empty':
      return 'Ended · Everyone left';
    case 'max_duration':
      return 'Ended · Reached 12 hours';
    case 'host_ended':
      return 'Ended · Ended by host';
    case 'event_cancelled':
      return 'Ended · Event cancelled';
    default:
      return 'Ended';
  }
}
