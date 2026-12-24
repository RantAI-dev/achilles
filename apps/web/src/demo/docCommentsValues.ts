// The request bodies of the docs comment routes: their shape (the server's `deny_unknown_fields`
// types, refused without field errors) and then their values, one field error each.

import { isItemAnchor } from './docCommentAnchor';
import type { DocCommentsStore, DocThreadAnchor } from './docCommentsStore';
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
// An id of a deck, as the server checks it. Not taken from a deck or sheet model: the start bundle holds none.
const DECK_ID_RE = /^[A-Za-z0-9_-]{1,16}$/;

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
  anchor: DocThreadAnchor;
  body: string;
  mentionUserIds: string[] | null;
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** What the create bodies of both kinds share. */
function threadRest(obj: Json): { body: string; mentionUserIds: string[] | null } | null {
  const mentionUserIds = idList(obj.mentionUserIds);
  if (typeof obj.body !== 'string' || mentionUserIds === undefined) return null;
  return { body: obj.body, mentionUserIds };
}

export function threadShape(obj: Json): ThreadShape | null {
  if (!hasExactly(obj, ['anchor', 'generation', 'quotedText', 'body', 'mentionUserIds'])) return null;
  const { anchor, generation, quotedText } = obj;
  if (!isObject(anchor) || !hasExactly(anchor, ['start', 'end'])) return null;
  const { start, end } = anchor;
  const rest = threadRest(obj);
  if (typeof start !== 'string' || typeof end !== 'string' || typeof generation !== 'number') return null;
  if (!Number.isInteger(generation) || typeof quotedText !== 'string' || rest === null) return null;
  return { anchor: { kind: 'text', start, end, generation, quotedText }, ...rest };
}

export function slideThreadShape(obj: Json): ThreadShape | null {
  if (!hasExactly(obj, ['anchor', 'quotedText', 'body', 'mentionUserIds'])) return null;
  const { anchor } = obj;
  if (!isObject(anchor) || !hasExactly(anchor, ['pageId', 'elementId'])) return null;
  const { pageId } = anchor;
  const elementId = anchor.elementId ?? null;
  const quotedText = obj.quotedText ?? null;
  const rest = threadRest(obj);
  if (typeof pageId !== 'string' || (elementId !== null && typeof elementId !== 'string')) return null;
  if ((quotedText !== null && typeof quotedText !== 'string') || rest === null) return null;
  return { anchor: { kind: 'slide', pageId, elementId, quotedText }, ...rest };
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

function checkQuotedText(quotedText: string, errors: FieldError[]): void {
  if (DISALLOWED_CONTROL_RE.test(quotedText)) {
    errors.push(fieldError('/quotedText', 'invalid', 'Quoted text must not contain control characters.'));
  } else if (quotedText === '' || charLength(quotedText) > MAX_QUOTED_TEXT_CHARS) {
    errors.push(fieldError('/quotedText', 'invalid', 'Quoted text must be between 1 and 500 characters.'));
  }
}

export function checkThreadValues({ anchor }: ThreadShape, errors: FieldError[]): void {
  if (anchor.kind === 'text') {
    for (const [field, value] of [['/anchor/start', anchor.start], ['/anchor/end', anchor.end]]) {
      if (!isItemAnchor(value)) {
        errors.push(fieldError(field, 'invalid', 'Anchor position must be a valid Yjs relative position naming an item.'));
      }
    }
    if (anchor.generation < 1) errors.push(fieldError('/generation', 'invalid', 'Generation must be at least 1.'));
  } else {
    // The form only: the server opens no deck to look for them.
    for (const [field, id] of [['/anchor/pageId', anchor.pageId], ['/anchor/elementId', anchor.elementId]] as const) {
      if (id !== null && !DECK_ID_RE.test(id)) {
        errors.push(fieldError(field, 'invalid', 'An id is 1 to 16 letters, digits, underscores or hyphens.'));
      }
    }
  }
  if (anchor.quotedText !== null) checkQuotedText(anchor.quotedText, errors);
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
