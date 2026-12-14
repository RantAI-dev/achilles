import { useEffect, useMemo, useState } from 'react';
import type { MeetingDetail, MeetingMessage } from '../../../api/clients/meetings';
import { registerStoreReset } from '../../../store/resetRegistry';
import { formatUnreadBadge } from '../../chat/chatHelpers';

export interface MeetingChatSeenStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

type SeenMeeting = Pick<MeetingDetail, 'status' | 'startedAt' | 'hostId' | 'participants'>;

const SEEN_KEY_PREFIX = 'achilles:meeting-chat-seen:';
let resetGeneration = 0;

/** The sessionStorage key of one person's read mark in one meeting. */
export function meetingChatSeenStorageKey(currentUserId: string, meetingId: string): string {
  return `${SEEN_KEY_PREFIX}${encodeURIComponent(currentUserId)}:${encodeURIComponent(meetingId)}`;
}

/** Every storage access is guarded: blocked storage (private mode, sandboxed frames) reads as nothing seen. */
export function defaultMeetingChatSeenStorage(): MeetingChatSeenStorage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

// A demo reset starts `seq` at 1 again, and after a logout the marks are nobody's business.
registerStoreReset(() => {
  resetGeneration += 1;
  try {
    for (const key of Object.keys(globalThis.sessionStorage)) {
      if (key.startsWith(SEEN_KEY_PREFIX)) globalThis.sessionStorage.removeItem(key);
    }
  } catch {
    // Blocked storage holds no marks.
  }
});

function resolveStorage(storage: MeetingChatSeenStorage | null | undefined): MeetingChatSeenStorage | null {
  return storage === undefined ? defaultMeetingChatSeenStorage() : storage;
}

/** The stored newest read `seq` for this person and meeting; 0 when nothing valid is stored. */
export function readMeetingChatSeenSeq(
  storage: MeetingChatSeenStorage | null | undefined,
  currentUserId: string,
  meetingId: string
): number {
  const resolved = resolveStorage(storage);
  if (!resolved || !currentUserId || !meetingId) return 0;
  try {
    const raw = resolved.getItem(meetingChatSeenStorageKey(currentUserId, meetingId));
    if (raw === null) return 0;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0;
  } catch {
    return 0;
  }
}

/** Stores the read mark, keeping the larger of the stored and the new value so a stale tab cannot rewind it. */
export function writeMeetingChatSeenSeq(
  storage: MeetingChatSeenStorage | null | undefined,
  currentUserId: string,
  meetingId: string,
  seq: number
): void {
  const resolved = resolveStorage(storage);
  if (!resolved || !currentUserId || !meetingId || !Number.isFinite(seq) || seq <= 0) return;
  try {
    const current = readMeetingChatSeenSeq(resolved, currentUserId, meetingId);
    if (seq <= current) return;
    resolved.setItem(meetingChatSeenStorageKey(currentUserId, meetingId), String(Math.floor(seq)));
  } catch {
    // A read mark that cannot be stored only costs a recount after a reload.
  }
}

/**
 * Whether this person may move the read mark: they are in the meeting beyond the lobby. The host
 * is never in the lobby, so the waiting states only hold back everyone else. The meeting status
 * plays no part: a detail that still says idle must not swallow a message read at the bottom.
 */
export function canAdvanceMeetingChatSeen(meeting: SeenMeeting, currentUserId: string): boolean {
  const participant = meeting.participants.find((p) => p.userId === currentUserId);
  if (!participant || participant.admissionState === 'rejected') return false;
  const isHost = participant.role === 'host' || meeting.hostId === currentUserId;
  return isHost || (participant.admissionState !== 'pending' && participant.admissionState !== 'waiting');
}

/** Whether unread messages can count for this person: the meeting is live and they are in it beyond the lobby. */
export function meetingChatUnreadEligible(meeting: SeenMeeting, currentUserId: string): boolean {
  if (meeting.status !== 'live' || !meeting.startedAt) return false;
  return canAdvanceMeetingChatSeen(meeting, currentUserId);
}

export interface MeetingChatUnreadInput {
  meeting: SeenMeeting | undefined;
  messages: readonly MeetingMessage[];
  currentUserId: string;
  lastSeenSeq: number;
}

/**
 * Unread from the loaded log, never from a difference of two `seq` values, so messages the person
 * cannot read (an older session, a session lost in a gap) never inflate the count. Only the running
 * session counts: a message counts when it is from someone else, its `seq` is above the read mark,
 * and it was sent at or after the meeting started.
 */
export function countMeetingChatUnread({ meeting, messages, currentUserId, lastSeenSeq }: MeetingChatUnreadInput): number {
  if (!meeting || !meeting.startedAt || !meetingChatUnreadEligible(meeting, currentUserId)) return 0;
  const startedAt = Date.parse(meeting.startedAt);
  if (Number.isNaN(startedAt)) return 0;
  let count = 0;
  for (const message of messages) {
    if (message.senderId === currentUserId || message.seq <= lastSeenSeq) continue;
    const sentAt = Date.parse(message.createdAt);
    if (!Number.isNaN(sentAt) && sentAt >= startedAt) count += 1;
  }
  return count;
}

/** The newest `seq` in the loaded log; 0 while it is empty. */
export function meetingChatNewestSeq(messages: readonly MeetingMessage[]): number {
  let newest = 0;
  for (const message of messages) {
    if (message.seq > newest) newest = message.seq;
  }
  return newest;
}

/** What the badge shows: the count up to 99, then "99+"; nothing while there is nothing unread. */
export function formatMeetingChatUnreadBadge(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  return formatUnreadBadge(Math.floor(count));
}

/** The Chat button's name, with the unread count when there is one. */
export function meetingChatButtonLabel(count: number): string {
  const badge = formatMeetingChatUnreadBadge(count);
  if (!badge) return 'Chat';
  return `Chat, ${badge} unread ${count === 1 ? 'message' : 'messages'}`;
}

export interface UseMeetingChatSeenInput {
  meeting: MeetingDetail | undefined;
  currentUserId: string;
  messages: readonly MeetingMessage[];
  /** Whether the Chat panel is open. */
  panelOpen: boolean;
  /** Whether the open list sits at the bottom, as reported by the list itself. */
  atBottom: boolean;
  storage?: MeetingChatSeenStorage | null;
}

export interface MeetingChatSeen {
  lastSeenSeq: number;
  unreadCount: number;
}

/**
 * The read mark and the unread count for the open meeting. The mark moves to the newest loaded
 * `seq` only while the panel is open, the page is visible and the list is at the bottom, and it is
 * kept per person and meeting in sessionStorage so a reload does not resurrect read messages.
 */
export function useMeetingChatSeen({
  meeting,
  currentUserId,
  messages,
  panelOpen,
  atBottom,
  storage,
}: UseMeetingChatSeenInput): MeetingChatSeen {
  const meetingId = meeting?.id ?? '';
  const resolvedStorage = storage === undefined ? defaultMeetingChatSeenStorage() : storage;
  const seenKey = `${resetGeneration}:${currentUserId}:${meetingId}`;

  const [seenState, setSeenState] = useState(() => ({
    key: seenKey,
    seq: readMeetingChatSeenSeq(resolvedStorage, currentUserId, meetingId),
  }));
  // A new person or meeting reads its own stored mark instead of the previous one.
  if (seenState.key !== seenKey) {
    setSeenState({ key: seenKey, seq: readMeetingChatSeenSeq(resolvedStorage, currentUserId, meetingId) });
  }
  const lastSeenSeq =
    seenState.key === seenKey
      ? seenState.seq
      : readMeetingChatSeenSeq(resolvedStorage, currentUserId, meetingId);

  const [pageVisible, setPageVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden'
  );
  useEffect(() => {
    const update = () => {
      setPageVisible(document.visibilityState !== 'hidden' && !document.hidden);
    };
    update();
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);

  const newestSeq = useMemo(() => meetingChatNewestSeq(messages), [messages]);

  useEffect(() => {
    if (!panelOpen || !atBottom || !pageVisible) return;
    if (!meeting || !canAdvanceMeetingChatSeen(meeting, currentUserId)) return;
    if (newestSeq <= lastSeenSeq) return;
    writeMeetingChatSeenSeq(resolvedStorage, currentUserId, meetingId, newestSeq);
    setSeenState((prev) =>
      prev.key === seenKey && prev.seq >= newestSeq ? prev : { key: seenKey, seq: newestSeq }
    );
  }, [panelOpen, atBottom, pageVisible, meeting, currentUserId, meetingId, newestSeq, lastSeenSeq, seenKey, resolvedStorage]);

  const unreadCount = countMeetingChatUnread({ meeting, messages, currentUserId, lastSeenSeq });
  return { lastSeenSeq, unreadCount };
}
