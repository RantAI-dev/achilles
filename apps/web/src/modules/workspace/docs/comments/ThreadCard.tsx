// One thread: its quote, the first comment and, once chosen, the replies and what may be done.
import React, { useEffect, useRef } from 'react';
import type { CommentThreadResponse } from '../../../../api/clients/docComments';
import { useCommentCache, useThreadComments } from '../../../../api/queries/useDocComments';
import { useCommentWrites } from '../../../../api/queries/useDocCommentWrites';
import { Button } from '../../../../components/ui/button';
import { cn } from '../../../../lib/cn';
import { change, sendDraft } from './actions';
import type { TextRange } from './anchors';
import { CommentForm } from './CommentForm';
import { CommentItem, type CommentTools } from './CommentItem';
import { replyDraft, type ChosenFrom, type CommentsStore, type Named } from './commentsStore';
import { useComments } from './useCommentThreads';

export interface ThreadCardProps {
  assetId: string;
  store: CommentsStore;
  thread: CommentThreadResponse;
  /** Undefined until it is judged, null when the text is gone. */
  place: TextRange | null | undefined;
  /** How it was chosen, or null when it is not. */
  chosen: ChosenFrom | null;
  onChoose: () => void;
}

const Replies: React.FC<{ assetId: string; thread: CommentThreadResponse; tools?: CommentTools }> = (props) => {
  const { assetId, thread, tools } = props;
  const { comments, isError, isPending, hasNextPage, fetchNextPage, refetch } = useThreadComments(
    assetId,
    thread.id,
    tools !== undefined,
  );
  const replies = comments.filter((comment) => comment.id !== thread.rootComment.id);
  return (
    <div className="flex flex-col gap-3 border-l border-border pl-3 empty:hidden">
      {replies.map((comment) => (
        <CommentItem key={comment.id} assetId={assetId} comment={comment} tools={tools} />
      ))}
      {tools && isPending && thread.replyCount > 0 && <p className="text-xs text-muted-foreground">Loading replies…</p>}
      {isError && (
        <p className="text-xs text-destructive">
          The replies could not be loaded.{' '}
          <button type="button" className="underline" onClick={() => void refetch()}>
            Try again
          </button>
        </p>
      )}
      {hasNextPage && (
        <Button type="button" variant="ghost" size="sm" onClick={() => void fetchNextPage()}>
          Show more replies
        </Button>
      )}
    </div>
  );
};

export const ThreadCard: React.FC<ThreadCardProps> = ({ assetId, store, thread, place, chosen, onChoose }) => {
  const card = useRef<HTMLElement>(null);
  const cache = useCommentCache(assetId);
  const writes = useCommentWrites(assetId);
  const gone = useComments(store).gone.has(thread.id);
  const tools = chosen && !gone ? { store, cache, writes } : undefined;
  useEffect(() => {
    // Chosen from its text or from a notification, it may be far down the list.
    if (chosen && chosen !== 'rail') card.current?.scrollIntoView({ block: 'nearest' });
  }, [chosen]);

  const reply = (body: string, mentions: readonly Named[]) => {
    const request = { body, mentionUserIds: mentions.filter((m) => body.includes(`@${m.displayName}`)).map((m) => m.id) };
    void sendDraft({
      store,
      cache,
      draft: replyDraft(thread.id),
      threadId: thread.id,
      request,
      run: (key) => writes.reply(thread.id, request, key),
      // A reply reopens a resolved thread.
      done: () => cache.refresh(thread.id),
    });
  };
  const resolve = () =>
    void change(store, cache, thread.id, async () => cache.upsert(await writes.resolve(thread.id, !thread.isResolved)));
  const replies = thread.replyCount === 1 ? '1 reply' : `${thread.replyCount} replies`;

  return (
    <article
      ref={card}
      aria-current={chosen ? 'true' : undefined}
      className={cn('flex flex-col gap-2 rounded-lg border border-border p-3', chosen && 'border-primary/60 bg-primary/5')}
    >
      <button
        type="button"
        aria-label={`Show “${thread.quotedText}” in the text`}
        onClick={onChoose}
        className="line-clamp-2 cursor-pointer rounded-sm border-l-2 border-primary/50 pl-2 text-left text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {thread.quotedText}
      </button>
      {gone ? (
        <p className="text-xs text-destructive">This comment was deleted. Your reply was not sent.</p>
      ) : (
        place === null && <p className="text-xs text-muted-foreground">The text was changed or removed</p>
      )}
      <CommentItem assetId={assetId} comment={thread.rootComment} tools={tools} root />
      {chosen ? (
        <Replies assetId={assetId} thread={thread} tools={tools} />
      ) : (
        thread.replyCount > 0 && (
          <Button type="button" variant="ghost" size="sm" className="self-start" onClick={onChoose}>
            {replies}
          </Button>
        )
      )}
      {tools && (
        <>
          {thread.access.canResolve && (
            <Button type="button" variant="outline" size="sm" className="self-start" onClick={resolve}>
              {thread.isResolved ? 'Reopen' : 'Resolve'}
            </Button>
          )}
          <CommentForm
            assetId={assetId}
            store={store}
            draft={replyDraft(thread.id)}
            keep={{ thread }}
            label="Reply"
            submitLabel="Reply"
            onSubmit={reply}
          />
        </>
      )}
      {gone && <DeletedReply store={store} threadId={thread.id} />}
    </article>
  );
};

/** What was typed into a thread that is gone, to copy or to give up. */
const DeletedReply: React.FC<{ store: CommentsStore; threadId: string }> = ({ store, threadId }) => {
  const text = useComments(store).drafts[replyDraft(threadId)]?.text;
  if (!text) return null;
  return (
    <div className="flex flex-col gap-2">
      <textarea
        aria-label="Reply"
        readOnly
        rows={3}
        value={text}
        className="w-full rounded-md border border-border bg-muted px-2 py-1.5 text-sm"
      />
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="self-end"
        onClick={() => store.getState().discard(replyDraft(threadId))}
      >
        Discard
      </Button>
    </div>
  );
};
