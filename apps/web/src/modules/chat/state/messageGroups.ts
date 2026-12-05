import type { ConversationKind, Member, Message } from '../../../api/clients/chat';

export interface MessageRun {
  senderId: string;
  isSelf: boolean;
  messages: Message[];
}

export interface DaySection {
  dayKey: string;
  runs: MessageRun[];
}

export interface ReadReceiptState {
  readers: number;
  total: number;
}

const FIVE_MINUTES_MS = 5 * 60 * 1000;

export function resolveIanaTimeZone(timeZone?: string): string {
  if (timeZone) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone });
      return timeZone;
    } catch {
      // Fixture/profile display strings like "WIB (GMT+7)" are not IANA identifiers.
    }
  }
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function formatDayKey(date: Date, formatter: Intl.DateTimeFormat): string {
  const parts = formatter.formatToParts(date);
  let year = '0000';
  let month = '01';
  let day = '01';
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
  }
  return `${year}-${month}-${day}`;
}

export function createDayKeyFormatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: resolveIanaTimeZone(timeZone),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
}

/**
 * Groups ascending messages into local-date sections and sender runs.
 * A new run starts on day change, sender change, or a gap strictly over 5 minutes.
 */
export function groupMessages(
  messages: readonly Message[],
  selfUserId: string,
  timeZone: string
): DaySection[] {
  if (messages.length === 0) return [];

  const formatter = createDayKeyFormatter(timeZone);
  const sections: DaySection[] = [];

  for (const msg of messages) {
    const date = new Date(msg.createdAt);
    const ts = date.getTime();
    const dayKey = Number.isNaN(ts) ? msg.createdAt.slice(0, 10) : formatDayKey(date, formatter);

    let currentSection = sections[sections.length - 1];
    if (!currentSection || currentSection.dayKey !== dayKey) {
      currentSection = {
        dayKey,
        runs: [
          {
            senderId: msg.senderId,
            isSelf: msg.senderId === selfUserId,
            messages: [msg],
          },
        ],
      };
      sections.push(currentSection);
      continue;
    }

    const currentRun = currentSection.runs[currentSection.runs.length - 1];
    const prevMsg = currentRun.messages[currentRun.messages.length - 1];
    const prevTs = Date.parse(prevMsg.createdAt);
    const gapMs = Number.isNaN(ts) || Number.isNaN(prevTs) ? 0 : ts - prevTs;
    const prevKind = prevMsg.kind ?? 'text';
    const msgKind = msg.kind ?? 'text';

    if (
      prevKind !== 'text' ||
      msgKind !== 'text' ||
      currentRun.senderId !== msg.senderId ||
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
  }

  return sections;
}

/**
 * The members who can see a message at `seq`: those whose history cut (W2-13) is below it. A reply's
 * visibility follows its root, so a thread passes the root's seq.
 */
export function membersWhoCanSee(members: readonly Member[], seq: number): readonly Member[] {
  return members.filter((m) => (m.hiddenThroughSeq ?? 0) < seq);
}

/**
 * Computes read receipt progress for an own message from the conversation's member cursors. A
 * member who joined with the history hidden cannot see the message, so they are not counted.
 */
export function readState(
  message: { seq: number; senderId: string },
  kind: ConversationKind,
  members: readonly Member[]
): ReadReceiptState {
  const visible = membersWhoCanSee(members, message.seq);
  const others =
    kind === 'channel'
      ? visible.filter((m) => m.isActive && m.userId !== message.senderId)
      : visible.filter((m) => m.userId !== message.senderId);

  let readers = 0;
  for (const m of others) {
    if (m.lastReadSeq >= message.seq) {
      readers += 1;
    }
  }
  return { readers, total: others.length };
}
