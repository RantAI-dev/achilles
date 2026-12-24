// One thread: where it is, the first comment and, once chosen, the replies and what may be done.
import React, { useEffect, useRef, type ReactNode } from 'react';
import { useStore } from 'zustand';
import type { StoreApi } from 'zustand/vanilla';
import type { CommentFamily, CommentThreadResponse, DocCommentResponse } from '../../../../api/clients/docComments';
import { useCommentCache, useThreadComments, type CommentCache } from '../../../../api/queries/useDocComments';
import { useCommentWrites } from '../../../../api/queries/useDocCommentWrites';
import { Button } from '../../../../components/ui/button';
import { cn } from '../../../../lib/cn';
import { change, mentionIds, namedIn, sendDraft } from './actions';
import type { TextRange } from './anchors';
import { CommentForm } from './CommentForm';
import { CommentItem, type CardWrites, type CommentTools } from './CommentItem';
import { replyDraft, type ChosenFrom, type CommentsState, type CommentsStore, type Named } from './commentsStore';

/** What a card reads of a thread of either family. */
export interface CardThread {
  id: string;
  isResolved: boolean;
  replyCount: number;
  rootComment: DocCommentResponse;
  access: { canResolve: boolean };
}

/** The routes a card reads and writes with. */
export interface CardFamily<Thread> {
  family: CommentFamily;
  useCommentCache: (assetId: string) => CommentCache<Thread>;
  useThreadComments: typeof useThreadComments;
  useCommentWrites: (assetId: string) => CardWrites<Thread>;
}

type CardStore<Thread> = Pick<StoreApi<CommentsState<Thread, unknown>>, 'getState' | 'getInitialState' | 'subscribe'>;

export interface CardProps<Thread> {
  of: CardFamily<Thread>;
  assetId: string;
  store: CardStore<Thread>;
  thread: Thread;
  /** How it was chosen, or null when it is not. */
  chosen: ChosenFrom | null;
  onChoose: () => void;
  /** What the button that shows its place holds, and how it is named. */
  about: ReactNode;
  showLabel: string;
  aboutClass?: string;
  /** Why it has no place any more. */
  note: string | null;
}

function Replies<Thread extends CardThread>(props: {
  of: CardFamily<Thread>;
  assetId: string;
  thread: Thread;
  tools?: CommentTools<Thread>;
}) {
  const { of, assetId, thread, tools } = props;
  const { comments, isError, isPending, hasNextPage, fetchNextPage, refetch } = of.useThreadComments(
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
}

export function Card<Thread extends CardThread>(props: CardProps<Thread>) {
  const { of, assetId, store, thread, chosen, onChoose, about, showLabel, aboutClass, note } = props;
  const card = useRef<HTMLElement>(null);
  const cache = of.useCommentCache(assetId);
  const writes = of.useCommentWrites(assetId);
  const gone = useStore(store, (state) => state.gone.has(thread.id));
  const tools = chosen && !gone ? { family: of.family, store, cache, writes } : undefined;
  useEffect(() => {
    // Chosen from its text or from a notification, it may be far down the list.
    if (chosen && chosen !== 'rail') card.current?.scrollIntoView({ block: 'nearest' });
  }, [chosen]);

  const reply = (body: string, mentions: readonly Named[]) => {
    const request = { body, mentionUserIds: mentionIds(namedIn(body, mentions)) };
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
        aria-label={showLabel}
        onClick={onChoose}
        className={cn(
          'line-clamp-2 cursor-pointer rounded-sm border-l-2 border-primary/50 pl-2 text-left text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring',
          aboutClass,
        )}
      >
        {about}
      </button>
      {gone ? (
        <p className="text-xs text-destructive">This comment was deleted. Your reply was not sent.</p>
      ) : (
        note !== null && <p className="text-xs text-muted-foreground">{note}</p>
      )}
      <CommentItem assetId={assetId} comment={thread.rootComment} tools={tools} root />
      {chosen ? (
        <Replies of={of} assetId={assetId} thread={thread} tools={tools} />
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
            family={of.family}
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
}

/** What was typed into a thread that is gone, to copy or to give up. */
function DeletedReply<Thread>({ store, threadId }: { store: CardStore<Thread>; threadId: string }) {
  const text = useStore(store, (state) => state.drafts[replyDraft(threadId)]?.text);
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
}

const DOCS: CardFamily<CommentThreadResponse> = { family: 'docs', useCommentCache, useThreadComments, useCommentWrites };

export interface ThreadCardProps {
  assetId: string;
  store: CommentsStore;
  thread: CommentThreadResponse;
  /** Undefined until it is judged, null when the text is gone. */
  place: TextRange | null | undefined;
  chosen: ChosenFrom | null;
  onChoose: () => void;
}

/** The card of a thread on a document's text. */
export const ThreadCard: React.FC<ThreadCardProps> = ({ place, ...props }) => (
  <Card
    of={DOCS}
    {...props}
    about={props.thread.quotedText}
    showLabel={`Show “${props.thread.quotedText}” in the text`}
    note={place === null ? 'The text was changed or removed' : null}
  />
);
