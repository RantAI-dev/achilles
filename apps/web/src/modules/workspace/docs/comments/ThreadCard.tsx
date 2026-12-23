// One thread: its quote, the first comment and, once chosen, the replies.
import React, { useEffect, useRef } from 'react';
import type { CommentThreadResponse } from '../../../../api/clients/docComments';
import { useThreadComments } from '../../../../api/queries/useDocComments';
import { Button } from '../../../../components/ui/button';
import { cn } from '../../../../lib/cn';
import type { TextRange } from './anchors';
import { CommentItem } from './CommentItem';
import type { ChosenFrom } from './commentsStore';

export interface ThreadCardProps {
  assetId: string;
  thread: CommentThreadResponse;
  /** Undefined until it is judged, null when the text is gone. */
  place: TextRange | null | undefined;
  /** How it was chosen, or null when it is not. */
  chosen: ChosenFrom | null;
  onChoose: () => void;
}

const Replies: React.FC<{ assetId: string; thread: CommentThreadResponse }> = ({ assetId, thread }) => {
  const { comments, isError, isPending, hasNextPage, fetchNextPage, refetch } = useThreadComments(assetId, thread.id, true);
  const replies = comments.filter((comment) => comment.id !== thread.rootComment.id);
  return (
    <div className="flex flex-col gap-3 border-l border-border pl-3">
      {replies.map((comment) => (
        <CommentItem key={comment.id} comment={comment} />
      ))}
      {isPending && thread.replyCount > 0 && <p className="text-xs text-muted-foreground">Loading replies…</p>}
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

export const ThreadCard: React.FC<ThreadCardProps> = ({ assetId, thread, place, chosen, onChoose }) => {
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    // Chosen from its text or from a notification, it may be far down the list.
    if (chosen && chosen !== 'rail') card.current?.scrollIntoView({ block: 'nearest' });
  }, [chosen]);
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
      {place === null && <p className="text-xs text-muted-foreground">The text was changed or removed</p>}
      <CommentItem comment={thread.rootComment} />
      {chosen ? (
        <Replies assetId={assetId} thread={thread} />
      ) : (
        thread.replyCount > 0 && (
          <Button type="button" variant="ghost" size="sm" className="self-start" onClick={onChoose}>
            {replies}
          </Button>
        )
      )}
    </article>
  );
};
