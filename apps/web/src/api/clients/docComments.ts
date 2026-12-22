import type { Transport } from '../http';
import type { components } from '../schema.gen';

export type CommentThreadResponse = components['schemas']['ThreadResponse'];
export type CommentThreadPageResponse = components['schemas']['ThreadPageResponse'];
export type DocCommentResponse = components['schemas']['CommentResponse'];
export type DocCommentPageResponse = components['schemas']['CommentPageResponse'];
export type CreateCommentThreadRequest = components['schemas']['CreateThreadRequest'];
export type CreateDocCommentRequest = components['schemas']['CreateCommentRequest'];
export type PatchDocCommentRequest = components['schemas']['PatchCommentRequest'];
export type MentionCandidatePageResponse = components['schemas']['CandidatePageResponse'];
export type MentionCandidateResponse = components['schemas']['CandidateResponse'];

export type CommentThreadStatus = 'open' | 'resolved' | 'all';
/** `comments` mentions in a comment (commenters and up), `document` in the body (viewers and up). */
export type MentionScope = 'comments' | 'document';

export interface CommentListPage {
  cursor?: string | null;
  limit?: number;
}

function docPath(assetId: string): string {
  return `/v1/docs/${encodeURIComponent(assetId)}`;
}

function threadPath(assetId: string, threadId: string): string {
  return `${docPath(assetId)}/comment-threads/${encodeURIComponent(threadId)}`;
}

function commentPath(assetId: string, commentId: string): string {
  return `${docPath(assetId)}/comments/${encodeURIComponent(commentId)}`;
}

function withQuery(path: string, params: Record<string, string | number | null | undefined>): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') query.set(name, String(value));
  }
  const text = query.toString();
  return text ? `${path}?${text}` : path;
}

function idempotencyHeaders(key: string | undefined): Record<string, string> | undefined {
  return key ? { 'Idempotency-Key': key } : undefined;
}

/** Newest first. A cursor is only valid with the status it was made for. */
export function listCommentThreads(
  t: Transport,
  assetId: string,
  query: CommentListPage & { status?: CommentThreadStatus } = {},
  signal?: AbortSignal,
): Promise<CommentThreadPageResponse> {
  const path = withQuery(`${docPath(assetId)}/comment-threads`, {
    status: query.status,
    limit: query.limit,
    cursor: query.cursor,
  });
  return t.request<CommentThreadPageResponse>({ method: 'GET', path, signal });
}

export function createCommentThread(
  t: Transport,
  assetId: string,
  body: CreateCommentThreadRequest,
  idempotencyKey?: string,
): Promise<CommentThreadResponse> {
  return t.request<CommentThreadResponse>({
    method: 'POST',
    path: `${docPath(assetId)}/comment-threads`,
    body,
    headers: idempotencyHeaders(idempotencyKey),
  });
}

export function getCommentThread(
  t: Transport,
  assetId: string,
  threadId: string,
  signal?: AbortSignal,
): Promise<CommentThreadResponse> {
  return t.request<CommentThreadResponse>({ method: 'GET', path: threadPath(assetId, threadId), signal });
}

export function setCommentThreadResolved(
  t: Transport,
  assetId: string,
  threadId: string,
  isResolved: boolean,
): Promise<CommentThreadResponse> {
  return t.request<CommentThreadResponse>({
    method: 'PATCH',
    path: threadPath(assetId, threadId),
    body: { isResolved },
  });
}

/** Oldest first, the root comment included. */
export function listThreadComments(
  t: Transport,
  assetId: string,
  threadId: string,
  query: CommentListPage = {},
  signal?: AbortSignal,
): Promise<DocCommentPageResponse> {
  const path = withQuery(`${threadPath(assetId, threadId)}/comments`, {
    limit: query.limit,
    cursor: query.cursor,
  });
  return t.request<DocCommentPageResponse>({ method: 'GET', path, signal });
}

export function createThreadComment(
  t: Transport,
  assetId: string,
  threadId: string,
  body: CreateDocCommentRequest,
  idempotencyKey?: string,
): Promise<DocCommentResponse> {
  return t.request<DocCommentResponse>({
    method: 'POST',
    path: `${threadPath(assetId, threadId)}/comments`,
    body,
    headers: idempotencyHeaders(idempotencyKey),
  });
}

export function getDocComment(
  t: Transport,
  assetId: string,
  commentId: string,
  signal?: AbortSignal,
): Promise<DocCommentResponse> {
  return t.request<DocCommentResponse>({ method: 'GET', path: commentPath(assetId, commentId), signal });
}

/** Leaving `mentionUserIds` out keeps the stored mentions. */
export function editDocComment(
  t: Transport,
  assetId: string,
  commentId: string,
  body: PatchDocCommentRequest,
): Promise<DocCommentResponse> {
  return t.request<DocCommentResponse>({ method: 'PATCH', path: commentPath(assetId, commentId), body });
}

/** Deleting a thread's root comment deletes the thread. */
export function deleteDocComment(t: Transport, assetId: string, commentId: string): Promise<void> {
  return t.request<void>({ method: 'DELETE', path: commentPath(assetId, commentId) });
}

export function listMentionCandidates(
  t: Transport,
  assetId: string,
  query: { scope?: MentionScope; q?: string; cursor?: string | null } = {},
  signal?: AbortSignal,
): Promise<MentionCandidatePageResponse> {
  const path = withQuery(`${docPath(assetId)}/mention-candidates`, {
    scope: query.scope,
    q: query.q,
    cursor: query.cursor,
  });
  return t.request<MentionCandidatePageResponse>({ method: 'GET', path, signal });
}

/** Tells the server about people newly mentioned in the document body, so it can notify them. */
export function notifyDocMentions(
  t: Transport,
  assetId: string,
  userIds: string[],
  idempotencyKey?: string,
): Promise<void> {
  return t.request<void>({
    method: 'POST',
    path: `${docPath(assetId)}/mentions`,
    body: { userIds },
    headers: idempotencyHeaders(idempotencyKey),
  });
}
