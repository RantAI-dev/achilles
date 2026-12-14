import type { MeetingMessage } from '../../../api/clients/meetings';
import { formatDaySeparatorLabel } from '../../chat/chatHelpers';
import {
  createDayKeyFormatter,
  formatDayKey,
  resolveIanaTimeZone,
} from '../../chat/state/messageGroups';

export const MEETING_CHAT_MAX_CHARS = 4000;
export const MEETING_CHAT_COUNTER_FROM = 3800;

/** Builds the per-user, per-meeting composer draft key shared by the composer and chat sync. */
export function meetingDraftKey(userId: string, meetingId: string): string {
  return `meeting:${userId}:${meetingId}`;
}

const FIVE_MINUTES_MS = 5 * 60 * 1000;
// Strip C0/C1 control characters except tab (\u0009) and newline (\u000A).
const DISALLOWED_CONTROL_CHARS_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
const COUNTER_FORMAT = new Intl.NumberFormat('en-US');

export interface MeetingMessageRun {
  senderId: string;
  isSelf: boolean;
  messages: MeetingMessage[];
}

export interface MeetingSessionSection {
  sessionNumber: number;
  dayKey: string;
  label: string;
  runs: MeetingMessageRun[];
}

/** Strips disallowed control characters (keeping newline and tab) and trims surrounding whitespace. */
export function sanitizeMeetingMessageBody(raw: string): string {
  return raw.replace(DISALLOWED_CONTROL_CHARS_RE, '').trim();
}

/** Counts Unicode code points (matching the server's `chars().count()` limit). */
export function countCodePoints(text: string): number {
  return [...text].length;
}

/** Formats the length counter shown from 3,800 characters upward, or null below threshold. */
export function formatMeetingChatCounter(charCount: number): string | null {
  if (charCount < MEETING_CHAT_COUNTER_FROM) return null;
  return `${COUNTER_FORMAT.format(charCount)} / ${COUNTER_FORMAT.format(MEETING_CHAT_MAX_CHARS)}`;
}

function resolveDayKey(iso: string, formatter: Intl.DateTimeFormat): { dayKey: string; ts: number } {
  const date = new Date(iso);
  const ts = date.getTime();
  const dayKey = Number.isNaN(ts) ? iso.slice(0, 10) : formatDayKey(date, formatter);
  return { dayKey, ts };
}

/**
 * Groups ascending meeting messages by session and sender runs.
 * A session divider uses the local date of its first loaded message; a new run starts on
 * session change, day change, sender change, or a gap strictly over 5 minutes.
 */
export function groupMeetingMessages(
  messages: readonly MeetingMessage[],
  selfUserId: string,
  timeZone?: string,
  now: Date = new Date()
): MeetingSessionSection[] {
  if (messages.length === 0) return [];

  const tz = resolveIanaTimeZone(timeZone);
  const formatter = createDayKeyFormatter(tz);
  const sections: MeetingSessionSection[] = [];
  let prevDayKey = '';
  let prevTs = Number.NaN;

  for (const msg of messages) {
    const { dayKey, ts } = resolveDayKey(msg.createdAt, formatter);
    let currentSection = sections[sections.length - 1];

    if (!currentSection || currentSection.sessionNumber !== msg.sessionNumber) {
      const dayLabel = formatDaySeparatorLabel(dayKey, tz, now);
      currentSection = {
        sessionNumber: msg.sessionNumber,
        dayKey,
        label: `Session ${msg.sessionNumber} · ${dayLabel}`,
        runs: [
          {
            senderId: msg.senderId,
            isSelf: msg.senderId === selfUserId,
            messages: [msg],
          },
        ],
      };
      sections.push(currentSection);
      prevDayKey = dayKey;
      prevTs = ts;
      continue;
    }

    const currentRun = currentSection.runs[currentSection.runs.length - 1];
    const gapMs = Number.isNaN(ts) || Number.isNaN(prevTs) ? 0 : ts - prevTs;

    if (
      currentRun.senderId !== msg.senderId ||
      dayKey !== prevDayKey ||
      gapMs > FIVE_MINUTES_MS
    ) {
      currentSection.runs.push({
        senderId: msg.senderId,
        isSelf: msg.senderId === selfUserId,
        messages: [msg],
      });
    } else {
      currentRun.messages.push(msg);
    }

    prevDayKey = dayKey;
    prevTs = ts;
  }

  return sections;
}
