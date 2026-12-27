// The field of a new comment, a reply or an edit.
import React from 'react';
import { Button } from '../../../../components/ui/button';
import { pruneMentions } from '../../../../components/mentions/mentionAt';
import { cn } from '../../../../lib/cn';
import { MentionTextarea } from '../mentions/MentionTextarea';
import { bodyLength, canSend, MAX_BODY_CHARS } from './actions';
import { NO_DRAFT, type CommentsStore, type Draft, type Named } from './commentsStore';
import { useComments } from './useCommentThreads';

/** From here on the count shows. */
const COUNT_FROM = MAX_BODY_CHARS - 400;

export interface CommentFormProps {
  assetId: string;
  store: CommentsStore;
  draft: string;
  label: string;
  submitLabel: string;
  /** The text before anything is typed: the comment being edited. */
  initial?: Pick<Draft, 'text' | 'mentions'>;
  /** Kept with the draft, so a reply outlives its thread. */
  keep?: Partial<Draft>;
  autoFocus?: boolean;
  disabled?: boolean;
  onSubmit: (body: string, mentions: readonly Named[]) => void;
  onCancel?: () => void;
}

export const CommentForm: React.FC<CommentFormProps> = (props) => {
  const { assetId, store, draft, label, submitLabel, initial, keep, autoFocus, disabled, onSubmit, onCancel } = props;
  const value = useComments(store).drafts[draft] ?? { ...NO_DRAFT, ...initial };
  const { text, mentions, sending, error } = value;
  const length = bodyLength(text);
  const ready = !disabled && !sending && canSend(text);
  const submit = () => ready && onSubmit(text.trim(), mentions);
  return (
    <form
      noValidate
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <MentionTextarea
        assetId={assetId}
        aria-label={label}
        placeholder={label}
        rows={3}
        value={text}
        readOnly={sending}
        autoFocus={autoFocus}
        onText={(next, picked) => {
          const combined = picked ? [...mentions.filter((m) => m.id !== picked.id), picked] : mentions;
          store.getState().write(draft, {
            ...keep,
            mentions: pruneMentions(next, combined),
            text: next,
          });
        }}
        onKeyDown={(event) => {
          if (event.repeat || event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            submit();
          }
        }}
        className="max-h-48 w-full resize-none rounded-md border border-border bg-background px-2 py-1.5 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring md:text-sm"
      />
      {length > COUNT_FROM && (
        <p
          className={cn('text-right text-xs tabular-nums text-muted-foreground', length > MAX_BODY_CHARS && 'text-destructive')}
        >
          {length}/{MAX_BODY_CHARS}
        </p>
      )}
      {error && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-xs text-destructive">
          <span>{error}</span>
          <Button type="button" variant="outline" size="sm" disabled={!ready} onClick={submit}>
            Try again
          </Button>
        </div>
      )}
      <div className="flex justify-end gap-1">
        {onCancel && (
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button type="submit" size="sm" disabled={!ready}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
};
