import type { Conversation, Member } from '../../api/clients/chat';
import { getInitials } from '../../lib/initials';
import type { UserProfile } from '../../types/achilles';
import { callSystemMessageView } from '../calls/callSystemMessageView';
import { createDayKeyFormatter, formatDayKey, resolveIanaTimeZone } from './state/messageGroups';

export type ChatFilter = 'all' | 'unread' | 'groups' | 'dms';

export function conversationDisplayName(c: Conversation): string {
  if (c.kind === 'channel') return c.name ?? 'Untitled Channel';
  return c.peer?.displayName ?? c.name ?? 'Direct Message';
}

function parseDayKeyUtcMs(dayKey: string): number {
  const [y, m, d] = dayKey.split('-').map(Number);
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return Number.NaN;
  return Date.UTC(y, m - 1, d);
}

export function formatMessageTime(iso: string | null | undefined, timeZone?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const tz = resolveIanaTimeZone(timeZone);
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: tz });
}

export function formatFullDateTime(iso: string, timeZone?: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const tz = resolveIanaTimeZone(timeZone);
  return new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: tz,
  }).format(d);
}

export function formatDaySeparatorLabel(
  dayKey: string,
  timeZone?: string,
  now: Date = new Date()
): string {
  const tz = resolveIanaTimeZone(timeZone);
  const todayKey = formatDayKey(now, createDayKeyFormatter(tz));
  const dayMs = parseDayKeyUtcMs(dayKey);
  const todayMs = parseDayKeyUtcMs(todayKey);
  if (Number.isNaN(dayMs) || Number.isNaN(todayMs)) return dayKey;

  const diffDays = Math.round((todayMs - dayMs) / 86_400_000);
  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  if (diffDays >= 2 && diffDays < 7) {
    return new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' }).format(
      new Date(dayMs)
    );
  }
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(dayMs));
}

export function formatConversationListTime(
  iso: string | null | undefined,
  timeZone?: string,
  now: Date = new Date()
): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';

  const tz = resolveIanaTimeZone(timeZone);
  const fmt = createDayKeyFormatter(tz);
  const msgKey = formatDayKey(d, fmt);
  const todayKey = formatDayKey(now, fmt);
  const diffDays = Math.round((parseDayKeyUtcMs(todayKey) - parseDayKeyUtcMs(msgKey)) / 86_400_000);

  if (diffDays === 0) {
    return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: tz });
  }
  if (diffDays >= 1 && diffDays < 7) {
    return new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: tz }).format(d);
  }
  const sameYear = msgKey.slice(0, 4) === todayKey.slice(0, 4);
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    ...(sameYear ? {} : { year: '2-digit' }),
    timeZone: tz,
  }).format(d);
}

export function formatConversationPreview(c: Conversation, selfUserId: string): string {
  const preview = c.lastMessage;
  if (preview) {
    const normalizedBody = preview.body.replace(/\s+/g, ' ').trim();
    // An attachment-only message shows the notification wording ("Sent a file: plan.pdf"), from the server.
    // A call line reads from the viewer's side ("You missed a video call"), not from the server's body.
    const call =
      preview.kind === 'system'
        ? callSystemMessageView(preview.system ?? null, selfUserId)
        : null;
    const content = call
      ? call.label
      : normalizedBody.length > 0
        ? normalizedBody
        : (preview.attachmentPreview ?? '');
    if (content) {
      // A system message's body is already a full sentence that names its actor.
      const prefix =
        preview.kind === 'system'
          ? ''
          : preview.senderId === selfUserId
          ? 'You: '
          : c.kind === 'channel' && preview.senderDisplayName
            ? `${preview.senderDisplayName.split(' ')[0]}: `
            : '';
      const text = `${prefix}${content}`;
      const threadRootId =
        'threadRootId' in preview ? (preview as { threadRootId: string | null }).threadRootId : null;
      return threadRootId ? `In thread: ${text}` : text;
    }
  }
  if (c.kind === 'ext_dm') return 'External Contact';
  return c.description || (c.kind === 'dm' ? 'Direct message' : 'No messages yet');
}

export function createConversationNameLookup(
  members: readonly Member[],
  usersById: ReadonlyMap<string, UserProfile>
): (userId: string) => string {
  const byId = new Map<string, Member>();
  for (const m of members) {
    byId.set(m.userId, m);
  }
  return (userId: string) => {
    const member = byId.get(userId);
    if (member?.displayName) return member.displayName;
    if (members.length === 0) {
      const fallback = usersById.get(userId)?.name;
      if (fallback) return fallback;
    }
    return 'Former member';
  };
}

export function formatUnreadBadge(count: number): string {
  return count > 99 ? '99+' : String(count);
}

/** Whether a MIME type is an image; the bubble and the quote snippet both ask this. */
export function isImageContentType(contentType: string): boolean {
  return contentType.trim().toLowerCase().startsWith('image/');
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function initialsForName(name: string): string {
  return getInitials(name);
}

export function syntheticUserProfile(
  id: string,
  displayName: string,
  roleLabel = ''
): UserProfile {
  return {
    id,
    name: displayName,
    initials: initialsForName(displayName),
    role: roleLabel,
    departmentId: '',
    departmentName: '',
    email: '',
    orgRole: 'member',
    workingHours: '',
    timezone: 'UTC',
    status: 'available',
    avatarColor: '#64748B',
  };
}

export function buildMemberDisplayProfile(
  userId: string,
  member: Member | undefined,
  orgUsersById: Map<string, UserProfile>
): { displayName: string; profile: UserProfile } {
  const orgUser = orgUsersById.get(userId);
  const displayName = member?.displayName ?? orgUser?.name ?? 'Unknown User';
  if (orgUser) {
    return {
      displayName,
      profile: orgUser.name === displayName ? orgUser : { ...orgUser, name: displayName },
    };
  }
  const roleLabel = member?.isExternal
    ? 'External Contact'
    : member?.isGuest
      ? 'External Guest'
      : '';
  return {
    displayName,
    profile: syntheticUserProfile(userId, displayName, roleLabel),
  };
}

export function buildPeerUserProfile(
  conv: Conversation,
  orgUsersById: Map<string, UserProfile>
): UserProfile {
  const peerId = conv.peer?.userId ?? '';
  const orgUser = peerId ? orgUsersById.get(peerId) : undefined;
  if (orgUser) return orgUser;
  const label = conv.kind === 'ext_dm' ? 'External Contact' : '';
  return syntheticUserProfile(peerId || conv.id, conversationDisplayName(conv), label);
}
