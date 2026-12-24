// The demo's `doc_comment_threads` and `doc_comments` rows.

/** Where a thread is anchored: a range of a Doc's text, or a slide of a deck or one object of it. */
export type DocThreadAnchor =
  | { kind: 'text'; start: string; end: string; generation: number; quotedText: string }
  | { kind: 'slide'; pageId: string; elementId: string | null; quotedText: string | null };

export interface DocThreadRecord {
  id: string;
  orgId: string;
  assetId: string;
  anchor: DocThreadAnchor;
  createdBy: string;
  rootCommentId: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
  createdAt: string;
  updatedAt: string;
  /** Orders rows made within one millisecond, as the server's microsecond times do. */
  seq: number;
}

export interface DocCommentRecord {
  id: string;
  orgId: string;
  assetId: string;
  threadId: string;
  authorId: string;
  body: string;
  mentionIds: string[];
  editedAt: string | null;
  createdAt: string;
  updatedAt: string;
  seq: number;
}

export class DocCommentsStore {
  threads = new Map<string, DocThreadRecord>();
  comments = new Map<string, DocCommentRecord>();

  reset(): void {
    this.threads.clear();
    this.comments.clear();
  }

  /** A thread's comments, oldest first; the root comment leads. */
  commentsOf(threadId: string): DocCommentRecord[] {
    return [...this.comments.values()].filter((c) => c.threadId === threadId).sort((a, b) => a.seq - b.seq);
  }

  threadOn(assetId: string, threadId: string): DocThreadRecord | undefined {
    const thread = this.threads.get(threadId);
    return thread?.assetId === assetId ? thread : undefined;
  }

  commentOn(assetId: string, commentId: string): DocCommentRecord | undefined {
    const comment = this.comments.get(commentId);
    return comment?.assetId === assetId ? comment : undefined;
  }

  /** Deletes a thread with its comments, and returns the ids of those comments. */
  dropThread(threadId: string): string[] {
    const ids = this.commentsOf(threadId).map((c) => c.id);
    for (const id of ids) this.comments.delete(id);
    this.threads.delete(threadId);
    return ids;
  }

  dropAsset(assetId: string): void {
    for (const thread of [...this.threads.values()]) {
      if (thread.assetId === assetId) this.dropThread(thread.id);
    }
  }
}
