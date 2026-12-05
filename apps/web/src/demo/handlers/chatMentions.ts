import type { components } from '../../api/schema.gen';
import {
  activeEligibleMembers,
  type ConversationMemberRecord,
  type ConversationRecord,
} from '../chatStore';
import { type FieldError, fieldError, parseUuid } from '../http';
import type { DemoStore } from '../store';
import { sameStringArray } from './chatShared';

export const MAX_MENTIONS_PER_MESSAGE = 50;
/** Most user groups one message may mention (W2-12); mirrors the server. */
export const MAX_MENTION_GROUPS = 10;

export type GroupMentionNoticeResponse = components['schemas']['GroupMentionNoticeResponse'];

export interface MentionHashInput {
  mentionIdsKey: string[];
  hasMentionAll: boolean;
}

export interface ParsedSendMentions {
  rawMentionIds: string[];
  rawGroupIds: string[];
  hasMentionAll: boolean;
}

/**
 * A mentioned group the sender can see (W2-12). `memberIds` are its active non-guest members who
 * are in the conversation, minus the sender. `outsideCount` counts the active non-guest members
 * outside the conversation, minus the sender. Both come from one pass over the group, as on the server.
 */
export interface ResolvedMentionGroup {
  groupId: string;
  memberIds: string[];
  outsideCount: number;
}

export function parseSendMentions(
  obj: Record<string, unknown>,
  errors: FieldError[]
): ParsedSendMentions {
  const rawGroupIds: string[] = [];
  if ('mentionGroupIds' in obj && obj.mentionGroupIds !== null && obj.mentionGroupIds !== undefined) {
    if (!Array.isArray(obj.mentionGroupIds)) {
      errors.push(
        fieldError('/mentionGroupIds', 'invalid', 'mentionGroupIds must be an array of group ids.')
      );
    } else if (obj.mentionGroupIds.length > MAX_MENTION_GROUPS) {
      errors.push(fieldError('/mentionGroupIds', 'too_many', 'Mention at most 10 groups per message.'));
    } else {
      for (let i = 0; i < obj.mentionGroupIds.length; i += 1) {
        const parsed = typeof obj.mentionGroupIds[i] === 'string' ? parseUuid(obj.mentionGroupIds[i] as string) : null;
        if (!parsed) {
          errors.push(fieldError(`/mentionGroupIds/${i}`, 'invalid', 'Use a valid UUID.'));
        } else if (rawGroupIds.includes(parsed)) {
          errors.push(fieldError(`/mentionGroupIds/${i}`, 'duplicate', 'Duplicate group id.'));
        } else {
          rawGroupIds.push(parsed);
        }
      }
    }
  }

  const rawMentionIds: string[] = [];
  if ('mentionUserIds' in obj && obj.mentionUserIds !== null && obj.mentionUserIds !== undefined) {
    if (!Array.isArray(obj.mentionUserIds)) {
      errors.push(
        fieldError('/mentionUserIds', 'invalid', 'mentionUserIds must be an array of UUID strings.')
      );
    } else if (obj.mentionUserIds.length > MAX_MENTIONS_PER_MESSAGE) {
      errors.push(
        fieldError('/mentionUserIds', 'too_many', 'Mention at most 50 users per message.')
      );
    } else {
      for (let i = 0; i < obj.mentionUserIds.length; i += 1) {
        const item = obj.mentionUserIds[i];
        if (typeof item !== 'string') {
          errors.push(
            fieldError(`/mentionUserIds/${i}`, 'invalid', 'Mention id must be a UUID string.')
          );
          continue;
        }
        const parsed = parseUuid(item);
        if (!parsed) {
          errors.push(fieldError(`/mentionUserIds/${i}`, 'invalid', 'Use a valid UUID.'));
          continue;
        }
        if (rawMentionIds.includes(parsed)) {
          errors.push(fieldError(`/mentionUserIds/${i}`, 'duplicate', 'Duplicate user id.'));
          continue;
        }
        rawMentionIds.push(parsed);
      }
    }
  }

  let hasMentionAll = false;
  if ('hasMentionAll' in obj && obj.hasMentionAll !== null && obj.hasMentionAll !== undefined) {
    if (typeof obj.hasMentionAll !== 'boolean') {
      errors.push(fieldError('/hasMentionAll', 'invalid', 'hasMentionAll must be a boolean.'));
    } else {
      hasMentionAll = obj.hasMentionAll;
    }
  }

  return { rawMentionIds, rawGroupIds, hasMentionAll };
}

/**
 * Normalized mentions for route-8 idempotency comparison; `null` when absent/empty. Mentioned
 * groups join the key as `group:{id}`, the same shape the server hashes (W2-12).
 */
export function normalizeMentionsForHash(
  rawMentionIds: readonly string[],
  hasMentionAll: boolean,
  groupIds: readonly string[] = []
): MentionHashInput | null {
  // Repeats never get here: parseSendMentions rejects them (W2-15).
  const mentionIdsKey = [...rawMentionIds, ...groupIds.map((id) => `group:${id}`)].sort();
  if (mentionIdsKey.length === 0 && !hasMentionAll) {
    return null;
  }
  return { mentionIdsKey, hasMentionAll };
}

/**
 * The groups the sender can see (W2-12). A guest sees none. A group that is deleted or lies outside
 * the organization is dropped, so it stays plain text and notifies nobody.
 */
export function resolveVisibleMentionGroups(
  store: DemoStore,
  caller: { userId: string; orgId: string; role: string },
  conv: ConversationRecord,
  rawGroupIds: readonly string[]
): ResolvedMentionGroup[] {
  if (caller.role === 'guest') return [];
  const inConversation = new Set(activeEligibleMembers(store, conv).map((m) => m.userId));
  const groups: ResolvedMentionGroup[] = [];
  for (const groupId of rawGroupIds) {
    if (!store.directory.findOrgUserGroup(caller.orgId, groupId)) continue;
    const eligible = store.directory.userGroupMembers
      .filter((gm) => gm.orgId === caller.orgId && gm.groupId === groupId)
      .map((gm) => gm.userId)
      .filter((userId) => userId !== caller.userId && isActiveNonGuest(store, caller.orgId, userId))
      .sort();
    groups.push({
      groupId,
      memberIds: eligible.filter((userId) => inConversation.has(userId)),
      outsideCount: eligible.filter((userId) => !inConversation.has(userId)).length,
    });
  }
  return groups;
}

function isActiveNonGuest(store: DemoStore, orgId: string, userId: string): boolean {
  const user = store.users.get(userId);
  const membership = store.findMembership(orgId, userId);
  return (
    user !== undefined &&
    user.status === 'active' &&
    membership !== undefined &&
    membership.deactivatedAt === null &&
    membership.role !== 'guest'
  );
}

/**
 * Drops each resolved group that no longer exists in the sender's organization (W2-15). The groups
 * were resolved before the write, so a delete may have happened since. The check runs right before
 * the write, as the server's share-locked re-check does. A dropped group is plain text.
 */
export function dropDeletedMentionGroups(
  store: DemoStore,
  orgId: string,
  groups: readonly ResolvedMentionGroup[]
): ResolvedMentionGroup[] {
  return groups.filter((group) => store.directory.findOrgUserGroup(orgId, group.groupId) !== undefined);
}

/**
 * The send response's sender-only hints, added only when there are some (W2-15). A replay passes
 * the stored notices, so it returns what the first response returned.
 */
export function withGroupNotices<T extends object>(
  message: T,
  notices: readonly GroupMentionNoticeResponse[]
): T | (T & { groupMentionNotices: GroupMentionNoticeResponse[] }) {
  return notices.length > 0 ? { ...message, groupMentionNotices: [...notices] } : message;
}

/**
 * One notice per group with members outside the conversation. The sender never counts as outside.
 * Groups with no such member produce no notice.
 */
export function groupMentionNoticesFor(
  groups: readonly ResolvedMentionGroup[]
): GroupMentionNoticeResponse[] {
  return groups
    .filter((group) => group.outsideCount > 0)
    .map((group) => ({ groupId: group.groupId, notInConversation: group.outsideCount }));
}

export function sameMentionsHash(a: MentionHashInput | null, b: MentionHashInput | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  if (a.hasMentionAll !== b.hasMentionAll) return false;
  return sameStringArray(a.mentionIdsKey, b.mentionIdsKey);
}

/** Keeps requested ids in request order, deduplicated, minus sender, intersected with active members. */
export function filterStoredMentionUserIds(
  store: DemoStore,
  conv: ConversationRecord,
  senderUserId: string,
  rawMentionIds: readonly string[]
): string[] {
  const activeIds = new Set(activeEligibleMembers(store, conv).map((m) => m.userId));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const uid of rawMentionIds) {
    if (uid === senderUserId || !activeIds.has(uid) || seen.has(uid)) continue;
    seen.add(uid);
    out.push(uid);
  }
  return out;
}

export function resolveMentionEventRecipients(
  store: DemoStore,
  conv: ConversationRecord,
  senderUserId: string,
  storedMentionUserIds: readonly string[],
  hasMentionAll: boolean,
  groupMemberIds: readonly string[] = []
): ConversationMemberRecord[] {
  const active = activeEligibleMembers(store, conv).filter((m) => m.userId !== senderUserId);
  if (hasMentionAll) return active;
  const wantedIds = [...storedMentionUserIds, ...groupMemberIds];
  if (wantedIds.length === 0) return [];
  // Direct mentions and group members share one set, so a person named twice is notified once.
  const wanted = new Set(wantedIds);
  return active.filter((m) => wanted.has(m.userId));
}
