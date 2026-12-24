// Who may do what on a document's comments, and how the rows read to one caller
// (crates/achilles-docs/src/comments/rules.rs and the `*_document_*` checks of achilles-workspace).

import type { components } from '../api/schema.gen';
import type { DocCommentRecord, DocThreadRecord } from './docCommentsStore';
import type { CallerContext } from './handlers/auth';
import { errorResponse } from './http';
import { computeMembershipStatus, type DemoStore } from './store';
import { assetAccess, canViewAsset } from './workspaceAccess';
import type { AssetRecord } from './workspaceStore';

type ThreadResponse = components['schemas']['ThreadResponse'];
type SlideThreadResponse = components['schemas']['SlideThreadResponse'];
type CommentResponse = components['schemas']['CommentResponse'];
type PersonRef = components['schemas']['PersonRefResponse'];

export type DocRole = 'viewer' | 'commenter' | 'editor' | 'owner';
/** The least role a route asks for. */
export type RequiredRole = 'viewer' | 'commenter' | 'editor';

const RANK: Record<DocRole, number> = { viewer: 0, commenter: 1, editor: 2, owner: 2 };

export function holds(role: DocRole, required: RequiredRole): boolean {
  return RANK[role] >= RANK[required];
}

/** The person as a caller of their own, when they are an active member of the org. */
export function memberCaller(store: DemoStore, orgId: string, userId: string): CallerContext | null {
  const user = store.users.get(userId);
  const membership = store.findMembership(orgId, userId);
  const org = store.orgs.get(orgId);
  if (!user || !membership || !org || computeMembershipStatus(user, membership) !== 'active') return null;
  return { userId, orgId, role: membership.role, user, membership, org };
}

/** Whether a person, caller or not, holds `required` on the asset now. */
export function personHolds(store: DemoStore, asset: AssetRecord, userId: string, required: RequiredRole): boolean {
  const person = memberCaller(store, asset.orgId, userId);
  return person !== null && canViewAsset(store, asset, person) && holds(assetAccess(store, asset, person).role as DocRole, required);
}

export type DocGate = { ok: true; asset: AssetRecord; role: DocRole } | { ok: false; response: Response };

/** The kind of asset whose comments a route serves; another kind is as absent. */
export type CommentedKind = 'doc' | 'slide';

function viewed(store: DemoStore, caller: CallerContext, assetId: string, kind: CommentedKind): AssetRecord | undefined {
  const asset = store.workspace.assets.get(assetId);
  return asset && asset.kind === kind && canViewAsset(store, asset, caller) ? asset : undefined;
}

function roleGate(store: DemoStore, caller: CallerContext, asset: AssetRecord, required: RequiredRole, requestId: string): DocGate {
  const role = assetAccess(store, asset, caller).role as DocRole;
  return holds(role, required)
    ? { ok: true, asset, role }
    : { ok: false, response: errorResponse('permission_denied', requestId) };
}

/** A read: a trashed document is as absent as one the caller cannot see. */
export function readDoc(
  store: DemoStore,
  caller: CallerContext,
  assetId: string,
  required: RequiredRole,
  requestId: string,
  kind: CommentedKind = 'doc',
): DocGate {
  const asset = viewed(store, caller, assetId, kind);
  if (!asset || asset.trashedAt !== null) return { ok: false, response: errorResponse('not_found', requestId) };
  return roleGate(store, caller, asset, required, requestId);
}

/** A write: anyone who sees a trashed document is told so, before their role is judged. */
export function writeDoc(
  store: DemoStore,
  caller: CallerContext,
  assetId: string,
  required: RequiredRole,
  requestId: string,
  kind: CommentedKind = 'doc',
): DocGate {
  const asset = viewed(store, caller, assetId, kind);
  if (!asset) return { ok: false, response: errorResponse('not_found', requestId) };
  if (asset.trashedAt !== null) return { ok: false, response: errorResponse('asset_trashed', requestId) };
  return roleGate(store, caller, asset, required, requestId);
}

export function canResolveThread(role: DocRole, thread: DocThreadRecord, userId: string): boolean {
  return holds(role, 'editor') || (holds(role, 'commenter') && thread.createdBy === userId);
}

export function canEditComment(role: DocRole, comment: DocCommentRecord, userId: string): boolean {
  return holds(role, 'commenter') && comment.authorId === userId;
}

export function canDeleteComment(role: DocRole, comment: DocCommentRecord | undefined, userId: string): boolean {
  return holds(role, 'editor') || (holds(role, 'commenter') && comment?.authorId === userId);
}

function personRef(store: DemoStore, userId: string | null): PersonRef | null {
  const user = userId === null ? undefined : store.users.get(userId);
  return user ? { id: user.id, displayName: user.displayName } : null;
}

export function toCommentResponse(store: DemoStore, comment: DocCommentRecord, userId: string, role: DocRole): CommentResponse {
  return {
    id: comment.id,
    threadId: comment.threadId,
    author: personRef(store, comment.authorId),
    body: comment.body,
    mentions: comment.mentionIds.flatMap((id) => personRef(store, id) ?? []),
    editedAt: comment.editedAt,
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt,
    access: {
      canEdit: canEditComment(role, comment, userId),
      canDelete: canDeleteComment(role, comment, userId),
    },
  };
}

export function toThreadResponse(
  store: DemoStore,
  thread: DocThreadRecord,
  userId: string,
  role: DocRole,
): ThreadResponse | SlideThreadResponse {
  const [root, ...replies] = store.docComments.commentsOf(thread.id);
  const answer = {
    id: thread.id,
    assetId: thread.assetId,
    isResolved: thread.resolvedAt !== null,
    resolvedAt: thread.resolvedAt,
    resolvedBy: personRef(store, thread.resolvedBy),
    rootComment: toCommentResponse(store, root, userId, role),
    replyCount: replies.length,
    lastReplyAt: replies.length > 0 ? replies[replies.length - 1].createdAt : null,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    access: {
      canResolve: canResolveThread(role, thread, userId),
      canDelete: canDeleteComment(role, root, userId),
    },
  };
  // A Doc's thread names a range and its generation; a deck's a slide and maybe an object on it.
  const { anchor } = thread;
  return anchor.kind === 'text'
    ? { ...answer, anchor: { start: anchor.start, end: anchor.end }, generation: anchor.generation, quotedText: anchor.quotedText }
    : { ...answer, anchor: { pageId: anchor.pageId, elementId: anchor.elementId }, quotedText: anchor.quotedText };
}
