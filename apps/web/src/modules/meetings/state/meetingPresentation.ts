import type { MeetingResponse } from '../../../api/clients/meetings';
import { formatMeetingStatusLabel } from './statusLabel';

/**
 * The one place that decides what a meeting's lifecycle state looks like and what can be done with
 * it. Only the server's `scheduleState` decides Past and Expired; the web never uses its own clock.
 * A missing or null `scheduleState` reads exactly as it did before the field existed.
 */
export interface MeetingPresentationInput {
  status: MeetingResponse['status'];
  endReason?: MeetingResponse['endReason'];
  scheduleState?: MeetingResponse['scheduleState'];
  expiresAt?: string | null;
}

export interface MeetingPresentation {
  label: string;
  tone: 'live' | 'upcoming' | 'muted';
  closed: 'expired' | 'ended' | null;
  canJoin: boolean;
  eventAction: 'Join Meeting' | 'View Meeting';
}

/** First match wins: live, ended, idle-expired (or refused grace), grace, idle otherwise. */
export function describeMeeting(
  meeting: MeetingPresentationInput,
  opts?: { joinRefused?: boolean }
): MeetingPresentation {
  const joinRefused = opts?.joinRefused ?? false;

  if (meeting.status === 'live') {
    return { label: formatMeetingStatusLabel(meeting), tone: 'live', closed: null, canJoin: true, eventAction: 'Join Meeting' };
  }
  if (meeting.status === 'ended') {
    return { label: formatMeetingStatusLabel(meeting), tone: 'muted', closed: 'ended', canJoin: false, eventAction: 'Join Meeting' };
  }
  if (meeting.scheduleState === 'expired' || (meeting.scheduleState === 'grace' && joinRefused)) {
    return { label: 'Expired', tone: 'muted', closed: 'expired', canJoin: false, eventAction: 'View Meeting' };
  }
  if (meeting.scheduleState === 'grace') {
    return { label: 'Past', tone: 'muted', closed: null, canJoin: true, eventAction: 'Join Meeting' };
  }
  if (joinRefused) {
    return { label: formatMeetingStatusLabel(meeting), tone: 'upcoming', closed: 'ended', canJoin: false, eventAction: 'Join Meeting' };
  }
  return { label: formatMeetingStatusLabel(meeting), tone: 'upcoming', closed: null, canJoin: true, eventAction: 'Join Meeting' };
}

/** Day and short month for a grace expiry, in the viewer's locale and zone. Null when unparseable. */
export function formatMeetingGraceDate(
  expiresAt: string | null | undefined,
  locale: string | undefined,
  timeZone: string
): string | null {
  if (!expiresAt) return null;
  const date = new Date(expiresAt);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', timeZone }).format(date);
}

/** The grace line on the meeting page; the date drops out when `expiresAt` is missing or unparseable. */
export function graceNoticeText(
  expiresAt: string | null | undefined,
  locale: string | undefined,
  timeZone: string
): string {
  const date = formatMeetingGraceDate(expiresAt, locale, timeZone);
  return date ? `Scheduled time passed. Open until ${date}` : 'Scheduled time passed.';
}
