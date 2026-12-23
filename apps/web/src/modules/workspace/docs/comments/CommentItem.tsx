// One comment. Everything a person wrote is drawn as text.
import React from 'react';
import type { DocCommentResponse } from '../../../../api/clients/docComments';

const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export const CommentHead: React.FC<{ comment: DocCommentResponse }> = ({ comment }) => (
  <p className="flex flex-wrap items-baseline gap-x-2 text-xs">
    <span className="font-semibold text-foreground">{comment.author?.displayName ?? 'Former member'}</span>
    <time dateTime={comment.createdAt} className="text-muted-foreground">
      {when.format(new Date(comment.createdAt))}
    </time>
    {comment.editedAt && <span className="text-muted-foreground">(edited)</span>}
  </p>
);

export const CommentBody: React.FC<{ comment: DocCommentResponse }> = ({ comment }) => (
  <p data-comment-body="" className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">
    {comment.body}
  </p>
);

export const CommentItem: React.FC<{ comment: DocCommentResponse }> = ({ comment }) => (
  <div className="flex flex-col gap-1">
    <CommentHead comment={comment} />
    <CommentBody comment={comment} />
  </div>
);
