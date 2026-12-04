import {
  activeEligibleMembers,
  type ConversationMemberRecord,
  type ConversationRecord,
} from '../chatStore';
import { type FieldError, fieldError, parseUuid } from '../http';
import type { DemoStore } from '../store';

export const MAX_MENTIONS_PER_MESSAGE = 50;

export interface MentionHashInput {
  mentionIdsKey: string[];
  hasMentionAll: boolean;
}

export interface ParsedSendMentions {
  rawMentionIds: string[];
  hasMentionAll: boolean;
}

export function parseSendMentions(
  obj: Record<string, unknown>,
  errors: FieldError[]
): ParsedSendMentions {
  const rawMentionIds: string[] = [];
  if ('mentionUserIds' in obj && obj.mentionUserIds !== null && obj.mentionUserIds !== undefined) {
    if (!Array.isArray(obj.mentionUserIds)) {
      errors.push(
        fieldError('/mentionUserIds', 'invalid_type', 'mentionUserIds must be an array of UUID strings.')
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
            fieldError(`/mentionUserIds/${i}`, 'invalid_type', 'Mention id must be a UUID string.')
          );
          continue;
        }
        const parsed = parseUuid(item);
        if (!parsed) {
          errors.push(fieldError(`/mentionUserIds/${i}`, 'invalid', 'Use a valid UUID.'));
          continue;
        }
        rawMentionIds.push(parsed);
      }
    }
  }

  let hasMentionAll = false;
  if ('hasMentionAll' in obj && obj.hasMentionAll !== null && obj.hasMentionAll !== undefined) {
    if (typeof obj.hasMentionAll !== 'boolean') {
      errors.push(fieldError('/hasMentionAll', 'invalid_type', 'hasMentionAll must be a boolean.'));
    } else {
      hasMentionAll = obj.hasMentionAll;
    }
  }

  return { rawMentionIds, hasMentionAll };
}

/** Normalized mentions for route-8 idempotency comparison; `null` when absent/empty. */
export function normalizeMentionsForHash(
  rawMentionIds: readonly string[],
  hasMentionAll: boolean
): MentionHashInput | null {
  const mentionIdsKey = [...new Set(rawMentionIds)].sort();
  if (mentionIdsKey.length === 0 && !hasMentionAll) {
    return null;
  }
  return { mentionIdsKey, hasMentionAll };
}

export function sameMentionsHash(a: MentionHashInput | null, b: MentionHashInput | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  if (a.hasMentionAll !== b.hasMentionAll) return false;
  if (a.mentionIdsKey.length !== b.mentionIdsKey.length) return false;
  for (let i = 0; i < a.mentionIdsKey.length; i += 1) {
    if (a.mentionIdsKey[i] !== b.mentionIdsKey[i]) return false;
  }
  return true;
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
  hasMentionAll: boolean
): ConversationMemberRecord[] {
  const active = activeEligibleMembers(store, conv).filter((m) => m.userId !== senderUserId);
  if (hasMentionAll) return active;
  if (storedMentionUserIds.length === 0) return [];
  const wanted = new Set(storedMentionUserIds);
  return active.filter((m) => wanted.has(m.userId));
}
