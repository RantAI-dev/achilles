import { useMemo } from 'react';
import { useChatActions, useConversations } from '../chat/state/useChat';
import { mentionsName } from '../../lib/mentions';
import { canViewEmail } from '../../lib/permissions';
import { readablePreview } from '../../lib/voiceMessage';
import { useAchilles } from '../../store/AchillesContext';
import type { UserProfile } from '../../types/achilles';

export interface InboxItem {
  id: string;
  /** Changes when the item gets new content (a chat's last message id), so "read here" resets. */
  version: string;
  kind: 'dm' | 'mention' | 'mail';
  /** Known workspace user, when the sender is one. */
  user: UserProfile | null;
  /** Initials for senders outside the workspace. */
  initials: string;
  title: string;
  sender: string;
  /** "Direct message", a channel name, or "Mail" / "Mail · External". */
  where: string;
  when: string;
  sortAt: number;
  unread: boolean;
  /** Full text for the preview dialog: the mail body, or the latest chat message. */
  body: string;
  /** Mail subject; chat items have none. */
  subject: string | null;
  /** Where "Open in …" goes, for the button label. */
  app: 'Mail' | 'Chat';
  /** Opens the item in its own app. */
  open: () => void;
  /** Marks the item read (on preview) or, for mail, unread again. */
  setRead: (read: boolean) => void;
}

const DAY = 86_400_000;

function startOfDay(t: number): number {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** "09:12" today, "Yesterday", otherwise "3 Dec". */
function shortTime(at: number, now: number): string {
  const diff = startOfDay(now) - startOfDay(at);
  if (diff <= 0) return new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (diff === DAY) return 'Yesterday';
  return new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

const initialsOf = (name: string) =>
  name
    .split(/\s+/)
    .map((p) => p[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

/** What a chat row says: the text, else the attachment wording (a voice message by its length). */
export function inboxBody(m: { body: string; attachmentPreview: string | null }): string {
  return m.body.trim() || readablePreview(m.attachmentPreview || 'Sent an attachment');
}

/**
 * Recent direct messages and @mentions from the chat list, and inbox mail from the mail store,
 * read and unread, newest first. Approvals are not included; the Inbox card puts them on top.
 */
export function useHomeInbox(): InboxItem[] {
  const { currentUser, users, emails, navigateToEntity, markEmailRead } = useAchilles();
  const { data: conversations = [] } = useConversations();
  const chat = useChatActions();

  return useMemo(() => {
    const now = Date.now();
    const first = currentUser.name.split(' ')[0];
    const items: InboxItem[] = [];

    for (const c of conversations) {
      const m = c.lastMessage;
      if (!m || c.archivedAt || m.senderId === currentUser.id) continue;
      const isDm = c.kind !== 'channel';
      const body = inboxBody(m);
      const mentioned = !isDm && mentionsName(m.body, first);
      if (!isDm && !mentioned) continue;
      const at = Date.parse(m.createdAt);
      items.push({
        id: `chat-${c.id}`,
        version: m.id,
        kind: isDm ? 'dm' : 'mention',
        user: users.find((u) => u.id === m.senderId) ?? null,
        initials: initialsOf(m.senderDisplayName),
        title: body,
        sender: m.senderDisplayName,
        where: isDm ? 'Direct message' : (c.name ?? 'Channel'),
        when: shortTime(at, now),
        sortAt: at,
        unread: c.unreadCount > 0,
        body,
        subject: null,
        app: 'Chat',
        open: () => navigateToEntity('chat', c.id),
        // Chat has no "mark unread"; reading the preview marks the conversation read.
        setRead: (read) => {
          if (read) chat.markRead(c.id);
        },
      });
    }

    const myDomain = currentUser.email.split('@')[1]?.toLowerCase();
    for (const e of emails) {
      if (e.folder !== 'inbox' || !canViewEmail(currentUser, e)) continue;
      const external = myDomain !== undefined && e.fromEmail.split('@')[1]?.toLowerCase() !== myDomain;
      // Mail times are display strings: "10:28" is today, anything else counts as older.
      const clock = /^(\d{1,2}):(\d{2})$/.exec(e.timestamp);
      const sortAt = clock
        ? startOfDay(now) + (Number(clock[1]) * 60 + Number(clock[2])) * 60_000
        : startOfDay(now) - DAY / 2;
      items.push({
        id: `mail-${e.id}`,
        version: e.id,
        kind: 'mail',
        user: users.find((u) => u.email.toLowerCase() === e.fromEmail.toLowerCase()) ?? null,
        initials: initialsOf(e.fromName),
        title: e.subject,
        sender: e.fromName,
        where: external ? 'Mail · External' : 'Mail',
        when: e.timestamp,
        sortAt,
        unread: e.unread,
        body: e.body || e.preview,
        subject: e.subject,
        app: 'Mail',
        open: () => navigateToEntity('mail', e.id),
        setRead: (read) => markEmailRead(e.id, !read),
      });
    }

    return items.sort((a, b) => b.sortAt - a.sortAt);
  }, [conversations, emails, users, currentUser, navigateToEntity, markEmailRead, chat]);
}
