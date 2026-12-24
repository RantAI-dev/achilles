// One comment with what its reader may do to it. Everything a person wrote is drawn as text.
import { useState } from 'react';
import type { StoreApi } from 'zustand/vanilla';
import type { CommentFamily, DocCommentResponse, PatchDocCommentRequest, CreateDocCommentRequest } from '../../../../api/clients/docComments';
import type { CommentCache } from '../../../../api/queries/useDocComments';
import { Button } from '../../../../components/ui/button';
import { change, mentionIds, namedIn, sendDraft } from './actions';
import { CommentForm } from './CommentForm';
import { editDraft, type CommentsState, type Named } from './commentsStore';

const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** The writes a card makes, of either family. */
export interface CardWrites<Thread> {
  reply: (threadId: string, body: CreateDocCommentRequest, key: string) => Promise<DocCommentResponse>;
  edit: (commentId: string, body: PatchDocCommentRequest) => Promise<DocCommentResponse>;
  remove: (commentId: string) => Promise<void>;
  resolve: (threadId: string, isResolved: boolean) => Promise<Thread>;
}

export interface CommentTools<Thread> {
  family: CommentFamily;
  store: Pick<StoreApi<CommentsState<Thread, unknown>>, 'getState' | 'getInitialState' | 'subscribe'>;
  cache: CommentCache<Thread>;
  writes: CardWrites<Thread>;
}

/** The ids of an edited comment: a stored one goes only when its `@name` was taken out of the text. */
function mentionsAfter(comment: DocCommentResponse, body: string, picked: readonly Named[]): string[] {
  const kept = comment.mentions.filter(
    (person) => !comment.body.includes(`@${person.displayName}`) || body.includes(`@${person.displayName}`),
  );
  return mentionIds([...kept, ...namedIn(body, picked)]);
}

export interface CommentItemProps<Thread> {
  assetId: string;
  comment: DocCommentResponse;
  /** None while the thread is not chosen or no longer there: then nothing is offered. */
  tools?: CommentTools<Thread>;
  /** The first comment: deleting it deletes the thread. */
  root?: boolean;
}

export function CommentItem<Thread>({ assetId, comment, tools, root = false }: CommentItemProps<Thread>) {
  const [mode, setMode] = useState<'read' | 'edit' | 'delete'>('read');
  const threadId = comment.threadId;

  const save = ({ store, cache, writes }: CommentTools<Thread>, body: string, picked: readonly Named[]) => {
    const request = { body, mentionUserIds: mentionsAfter(comment, body, picked) };
    void sendDraft({
      store,
      cache,
      draft: editDraft(comment.id),
      threadId,
      request,
      run: () => writes.edit(comment.id, request),
      done: () => {
        setMode('read');
        return cache.refresh(threadId);
      },
    });
  };
  const remove = ({ store, cache, writes }: CommentTools<Thread>) => {
    setMode('read');
    void change(store, cache, threadId, async () => {
      await writes.remove(comment.id);
      if (root) cache.remove(threadId);
      else await cache.refresh(threadId);
    });
  };

  return (
    <div className="flex flex-col gap-1">
      <p className="flex flex-wrap items-baseline gap-x-2 text-xs">
        <span className="font-semibold text-foreground">{comment.author?.displayName ?? 'Former member'}</span>
        <time dateTime={comment.createdAt} className="text-muted-foreground">
          {when.format(new Date(comment.createdAt))}
        </time>
        {comment.editedAt && <span className="text-muted-foreground">(edited)</span>}
      </p>
      {tools && mode === 'edit' ? (
        <CommentForm
          assetId={assetId}
          family={tools.family}
          store={tools.store}
          draft={editDraft(comment.id)}
          label="Edit comment"
          submitLabel="Save"
          initial={{ text: comment.body, mentions: [] }}
          autoFocus
          onSubmit={(body, picked) => save(tools, body, picked)}
          onCancel={() => {
            tools.store.getState().discard(editDraft(comment.id));
            setMode('read');
          }}
        />
      ) : (
        <p data-comment-body="" className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">
          {comment.body}
        </p>
      )}
      {tools && mode === 'delete' && (
        <div className="flex flex-wrap items-center gap-1 text-xs">
          <span className="mr-auto">{root ? 'Delete this comment and its replies?' : 'Delete this comment?'}</span>
          <Button type="button" variant="ghost" size="sm" onClick={() => setMode('read')}>
            Cancel
          </Button>
          <Button type="button" variant="destructive" size="sm" autoFocus onClick={() => remove(tools)}>
            Delete
          </Button>
        </div>
      )}
      {tools && mode === 'read' && (comment.access.canEdit || comment.access.canDelete) && (
        <div className="flex justify-end gap-1">
          {comment.access.canEdit && (
            <Button type="button" variant="ghost" size="sm" aria-label="Edit comment" onClick={() => setMode('edit')}>
              Edit
            </Button>
          )}
          {comment.access.canDelete && (
            <Button type="button" variant="ghost" size="sm" aria-label="Delete comment" onClick={() => setMode('delete')}>
              Delete
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
