import type { Transport } from '../http';
import type { components } from '../schema.gen';

export type CommentThreadResponse = components['schemas']['ThreadResponse'];
export type CommentThreadPageResponse = components['schemas']['ThreadPageResponse'];
export type DocCommentResponse = components['schemas']['CommentResponse'];
export type DocCommentPageResponse = components['schemas']['CommentPageResponse'];
export type CreateCommentThreadRequest = components['schemas']['CreateThreadRequest'];
export type SlideThreadResponse = components['schemas']['SlideThreadResponse'];
export type CreateSlideThreadRequest = components['schemas']['CreateSlideThreadRequest'];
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

/** The routes comments are on: a Doc's, under `/v1/docs`, or a deck's, under `/v1/slides`. */
export type CommentFamily = 'docs' | 'slides';

export interface ThreadPage<Thread> {
  data: Thread[];
  nextCursor?: string | null;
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

/** The comment calls of one family, typed by its thread and by the body that creates one. */
function commentClient<Thread, NewThread>(family: CommentFamily) {
  const assetPath = (assetId: string) => `/v1/${family}/${encodeURIComponent(assetId)}`;
  const threadPath = (assetId: string, threadId: string) =>
    `${assetPath(assetId)}/comment-threads/${encodeURIComponent(threadId)}`;
  const commentPath = (assetId: string, commentId: string) =>
    `${assetPath(assetId)}/comments/${encodeURIComponent(commentId)}`;

  return {
    family,

    /** Newest first. A cursor is only valid with the status it was made for. */
    listThreads(
      t: Transport,
      assetId: string,
      query: CommentListPage & { status?: CommentThreadStatus } = {},
      signal?: AbortSignal,
    ): Promise<ThreadPage<Thread>> {
      const path = withQuery(`${assetPath(assetId)}/comment-threads`, {
        status: query.status,
        limit: query.limit,
        cursor: query.cursor,
      });
      return t.request<ThreadPage<Thread>>({ method: 'GET', path, signal });
    },

    createThread(t: Transport, assetId: string, body: NewThread, idempotencyKey?: string): Promise<Thread> {
      return t.request<Thread>({
        method: 'POST',
        path: `${assetPath(assetId)}/comment-threads`,
        body,
        headers: idempotencyHeaders(idempotencyKey),
      });
    },

    getThread(t: Transport, assetId: string, threadId: string, signal?: AbortSignal): Promise<Thread> {
      return t.request<Thread>({ method: 'GET', path: threadPath(assetId, threadId), signal });
    },

    setResolved(t: Transport, assetId: string, threadId: string, isResolved: boolean): Promise<Thread> {
      return t.request<Thread>({ method: 'PATCH', path: threadPath(assetId, threadId), body: { isResolved } });
    },

    /** Oldest first, the root comment included. */
    listComments(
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
    },

    createComment(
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
    },

    getComment(t: Transport, assetId: string, commentId: string, signal?: AbortSignal): Promise<DocCommentResponse> {
      return t.request<DocCommentResponse>({ method: 'GET', path: commentPath(assetId, commentId), signal });
    },

    /** Leaving `mentionUserIds` out keeps the stored mentions. */
    editComment(
      t: Transport,
      assetId: string,
      commentId: string,
      body: PatchDocCommentRequest,
    ): Promise<DocCommentResponse> {
      return t.request<DocCommentResponse>({ method: 'PATCH', path: commentPath(assetId, commentId), body });
    },

    /** Deleting a thread's root comment deletes the thread. */
    deleteComment(t: Transport, assetId: string, commentId: string): Promise<void> {
      return t.request<void>({ method: 'DELETE', path: commentPath(assetId, commentId) });
    },

    /** A deck takes the `comments` scope only. */
    listMentionCandidates(
      t: Transport,
      assetId: string,
      query: { scope?: MentionScope; q?: string; cursor?: string | null } = {},
      signal?: AbortSignal,
    ): Promise<MentionCandidatePageResponse> {
      const path = withQuery(`${assetPath(assetId)}/mention-candidates`, {
        scope: query.scope,
        q: query.q,
        cursor: query.cursor,
      });
      return t.request<MentionCandidatePageResponse>({ method: 'GET', path, signal });
    },
  };
}

export type CommentClient<Thread, NewThread> = ReturnType<typeof commentClient<Thread, NewThread>>;

export const docComments = commentClient<CommentThreadResponse, CreateCommentThreadRequest>('docs');
export const slideComments = commentClient<SlideThreadResponse, CreateSlideThreadRequest>('slides');

export const {
  listThreads: listCommentThreads,
  createThread: createCommentThread,
  getThread: getCommentThread,
  setResolved: setCommentThreadResolved,
  listComments: listThreadComments,
  createComment: createThreadComment,
  getComment: getDocComment,
  editComment: editDocComment,
  deleteComment: deleteDocComment,
  listMentionCandidates,
} = docComments;

/**
 * Tells the server about people newly mentioned in the document body, so it can notify them. A deck
 * has no such route.
 */
export function notifyDocMentions(
  t: Transport,
  assetId: string,
  userIds: string[],
  idempotencyKey?: string,
): Promise<void> {
  return t.request<void>({
    method: 'POST',
    path: `/v1/docs/${encodeURIComponent(assetId)}/mentions`,
    body: { userIds },
    headers: idempotencyHeaders(idempotencyKey),
  });
}
