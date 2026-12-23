// One comment with what its reader may do to it. Everything a person wrote is drawn as text.
import React, { useState } from 'react';
import type { DocCommentResponse } from '../../../../api/clients/docComments';
import type { CommentCache } from '../../../../api/queries/useDocComments';
import type { CommentWrites } from '../../../../api/queries/useDocCommentWrites';
import { Button } from '../../../../components/ui/button';
import { change, sendDraft } from './actions';
import { CommentForm } from './CommentForm';
import { editDraft, type CommentsStore, type Named } from './commentsStore';

const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export interface CommentTools {
  store: CommentsStore;
  cache: CommentCache;
  writes: CommentWrites;
}

/** The ids of an edited comment: a stored one goes only when its `@name` was taken out of the text. */
function mentionsAfter(comment: DocCommentResponse, body: string, picked: readonly Named[]): string[] {
  const kept = comment.mentions.filter(
    (person) => !comment.body.includes(`@${person.displayName}`) || body.includes(`@${person.displayName}`),
  );
  const added = picked.filter((person) => body.includes(`@${person.displayName}`));
  return [...new Set([...kept, ...added].map((person) => person.id))];
}

export interface CommentItemProps {
  assetId: string;
  comment: DocCommentResponse;
  /** None while the thread is not chosen or no longer there: then nothing is offered. */
  tools?: CommentTools;
  /** The first comment: deleting it deletes the thread. */
  root?: boolean;
}

export const CommentItem: React.FC<CommentItemProps> = ({ assetId, comment, tools, root = false }) => {
  const [mode, setMode] = useState<'read' | 'edit' | 'delete'>('read');
  const threadId = comment.threadId;

  const save = ({ store, cache, writes }: CommentTools, body: string, picked: readonly Named[]) => {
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
  const remove = ({ store, cache, writes }: CommentTools) => {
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
};
