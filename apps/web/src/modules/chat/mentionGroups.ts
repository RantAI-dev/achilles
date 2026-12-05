import type { components } from '../../api/schema.gen';
import { includesMentionToken } from './state/mentions';

/** A user group the composer can mention. Only groups the caller can see are listed (W2-12).
 * The `@handle` token uses the group's stored handle, never its display name. */
export interface MentionGroup {
  groupId: string;
  handle: string;
  memberCount: number;
}

/** A group picked in the composer, kept until the send. */
export interface PickedGroupMention {
  groupId: string;
  handle: string;
}

export type GroupMentionNotice = components['schemas']['GroupMentionNoticeResponse'];

/** Keeps the picked group ids whose `@name` token still appears in `text`, in pick order, once each. */
export function pruneGroupMentions(text: string, picked: readonly PickedGroupMention[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of picked) {
    if (seen.has(item.groupId) || item.handle.length === 0) continue;
    if (includesMentionToken(text, `@${item.handle}`, true)) {
      seen.add(item.groupId);
      out.push(item.groupId);
    }
  }
  return out;
}

/**
 * The sender-only hint after a send: one line per group with members outside the conversation.
 * `nameOf` supplies the group's `@handle`, and 'group' is the fallback when no handle is known.
 */
export function groupMentionHintLines(
  notices: readonly GroupMentionNotice[],
  nameOf: (groupId: string) => string | null
): string[] {
  return notices.map((notice) => {
    const count = notice.notInConversation;
    const handle = nameOf(notice.groupId) ?? 'group';
    const members = count === 1 ? '1 member' : `${count} members`;
    const verb = count === 1 ? 'is' : 'are';
    const pastVerb = count === 1 ? 'was' : 'were';
    return `${members} of @${handle} ${verb} not in this chat and ${pastVerb} not notified.`;
  });
}
