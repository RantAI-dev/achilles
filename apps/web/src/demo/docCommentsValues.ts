// The request bodies of the docs comment routes: their shape (the server's `deny_unknown_fields`
// types, refused without field errors) and then their values, one field error each.

import { isItemAnchor } from './docCommentAnchor';
import type { DocCommentsStore } from './docCommentsStore';
import { personHolds, type RequiredRole } from './docCommentsAccess';
import type { CallerContext } from './handlers/auth';
import { charLength, type FieldError, fieldError, parseUuid, trimWhitespace } from './http';
import type { DemoStore } from './store';
import type { AssetRecord } from './workspaceStore';

const MAX_BODY_CHARS = 4000;
const MAX_QUOTED_TEXT_CHARS = 500;
const MAX_MENTION_IDS = 20;
// Every control character but `\n` and `\t`.
const DISALLOWED_CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;

type Json = Record<string, unknown>;

function hasExactly(obj: Json, keys: readonly string[]): boolean {
  return Object.keys(obj).every((key) => keys.includes(key));
}

/** `undefined` for a value that is not a list of UUIDs; `null` for an absent one. */
function idList(value: unknown): string[] | null | undefined {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) return undefined;
  const ids = value.map((id) => (typeof id === 'string' ? parseUuid(id) : null));
  return ids.every((id) => id !== null) ? (ids as string[]) : undefined;
}

export interface ThreadShape {
  anchorStart: string;
  anchorEnd: string;
  generation: number;
  quotedText: string;
  body: string;
  mentionUserIds: string[] | null;
}

export function threadShape(obj: Json): ThreadShape | null {
  if (!hasExactly(obj, ['anchor', 'generation', 'quotedText', 'body', 'mentionUserIds'])) return null;
  const { anchor, generation, quotedText, body } = obj;
  if (typeof anchor !== 'object' || anchor === null || Array.isArray(anchor)) return null;
  if (!hasExactly(anchor as Json, ['start', 'end'])) return null;
  const { start, end } = anchor as Json;
  const mentionUserIds = idList(obj.mentionUserIds);
  if (typeof start !== 'string' || typeof end !== 'string' || typeof generation !== 'number') return null;
  if (!Number.isInteger(generation) || typeof quotedText !== 'string' || typeof body !== 'string') return null;
  if (mentionUserIds === undefined) return null;
  return { anchorStart: start, anchorEnd: end, generation, quotedText, body, mentionUserIds };
}

/** The body of a reply and of an edit. */
export function commentShape(obj: Json): { body: string; mentionUserIds: string[] | null } | null {
  if (!hasExactly(obj, ['body', 'mentionUserIds']) || typeof obj.body !== 'string') return null;
  const mentionUserIds = idList(obj.mentionUserIds);
  return mentionUserIds === undefined ? null : { body: obj.body, mentionUserIds };
}

export function resolveShape(obj: Json): { isResolved: boolean } | null {
  if (!hasExactly(obj, ['isResolved']) || typeof obj.isResolved !== 'boolean') return null;
  return { isResolved: obj.isResolved };
}

export function notifyShape(obj: Json): { userIds: string[] } | null {
  if (!hasExactly(obj, ['userIds'])) return null;
  const userIds = idList(obj.userIds);
  return userIds ? { userIds } : null;
}

/** The trimmed body, with its field error added when it is refused. */
export function checkBody(raw: string, errors: FieldError[]): string {
  const body = trimWhitespace(raw);
  if (DISALLOWED_CONTROL_RE.test(body)) {
    errors.push(fieldError('/body', 'invalid', 'Comment body must not contain control characters.'));
  } else if (body === '' || charLength(body) > MAX_BODY_CHARS) {
    errors.push(fieldError('/body', 'invalid', 'Comment body must be between 1 and 4000 characters.'));
  }
  return body;
}

export function checkThreadValues(shape: ThreadShape, errors: FieldError[]): void {
  for (const [field, value] of [['/anchor/start', shape.anchorStart], ['/anchor/end', shape.anchorEnd]]) {
    if (!isItemAnchor(value)) {
      errors.push(fieldError(field, 'invalid', 'Anchor position must be a valid Yjs relative position naming an item.'));
    }
  }
  if (shape.generation < 1) errors.push(fieldError('/generation', 'invalid', 'Generation must be at least 1.'));
  if (DISALLOWED_CONTROL_RE.test(shape.quotedText)) {
    errors.push(fieldError('/quotedText', 'invalid', 'Quoted text must not contain control characters.'));
  } else if (shape.quotedText === '' || charLength(shape.quotedText) > MAX_QUOTED_TEXT_CHARS) {
    errors.push(fieldError('/quotedText', 'invalid', 'Quoted text must be between 1 and 500 characters.'));
  }
}

/** The ids once each, in the order given; `required` also refuses an empty list. */
export function checkMentionList(ids: string[] | null, field: string, required: boolean, errors: FieldError[]): string[] {
  const unique = [...new Set(ids ?? [])];
  if ((required && unique.length === 0) || unique.length > MAX_MENTION_IDS) {
    const message = required ? 'Provide between 1 and 20 unique user IDs.' : 'Mention at most 20 unique users.';
    errors.push(fieldError(field, 'invalid', message));
  }
  return unique;
}

/** The people a guest may know of: the document's owner and whoever wrote a comment on it. */
export function guestVisibleIds(comments: DocCommentsStore, asset: AssetRecord): Set<string> {
  const ids = new Set([asset.ownerId]);
  for (const comment of comments.comments.values()) {
    if (comment.assetId === asset.id) ids.add(comment.authorId);
  }
  return ids;
}

/** One error for every reason a person cannot be mentioned, so it tells nothing about them. */
export function mentionRefusal(
  store: DemoStore,
  caller: CallerContext,
  asset: AssetRecord,
  required: RequiredRole,
  ids: readonly string[],
  field: string,
): FieldError | null {
  const visible = caller.role === 'guest' ? guestVisibleIds(store.docComments, asset) : null;
  const allowed = ids.every(
    (id) => id === caller.userId || (personHolds(store, asset, id, required) && (visible === null || visible.has(id))),
  );
  return allowed ? null : fieldError(field, 'invalid', 'One or more users cannot be mentioned on this document.');
}
