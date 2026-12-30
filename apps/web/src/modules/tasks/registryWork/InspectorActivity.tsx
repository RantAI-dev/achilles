import React, { useEffect, useRef } from 'react';
import { ArrowUp } from 'lucide-react';
import { UserAvatar } from '../../../components/ui/UserAvatar';
import type { TaskItem, UserProfile } from '../../../types/achilles';
import { focusLost } from '../../../lib/focusLost';
import { isEnterToSend } from '../../../lib/enterToSend';
import { Section } from '../taskDetailParts';
import { useTaskDraft } from '../taskDrafts';

export interface InspectorActivityProps {
  item: TaskItem;
  getUser: (id: string) => UserProfile;
  readOnly: boolean;
  /** False when the comment was refused. */
  onComment: (content: string) => boolean;
}

export const InspectorActivity: React.FC<InspectorActivityProps> = ({ item, getUser, readOnly, onComment }) => {
  const [comment, setComment] = useTaskDraft(item.id, 'comment');
  const commentCount = item.comments?.length ?? 0;
  const postedFrom = useRef<number | null>(null);
  const announcer = useRef<HTMLParagraphElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (postedFrom.current === null || commentCount <= postedFrom.current) return;
    postedFrom.current = null;
    setComment('');
    if (announcer.current) announcer.current.textContent = `Comment posted. ${commentCount} in all.`;
    const form = textareaRef.current?.form;
    if (focusLost() || form?.contains(document.activeElement)) textareaRef.current?.focus({ preventScroll: true });
  }, [commentCount, setComment]);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = comment.trim();
    if (!trimmed || readOnly) return;
    postedFrom.current = onComment(trimmed) ? commentCount : null;
  };

  return (
    <>
      <Section title="History" aside={`${item.activityLog?.length ?? 0} entries`}>
        {(item.activityLog?.length ?? 0) === 0 ? (
          <p className="text-xs text-fg-3">No history yet.</p>
        ) : (
          <ol className="space-y-2.5">
            {(item.activityLog ?? []).map((entry) => {
              const actor = getUser(entry.actorId);
              return (
                <li key={entry.id} className="flex items-start gap-2 text-[13px] text-fg-2">
                  <UserAvatar user={actor} size="xs" className="mt-0.5" />
                  <span className="min-w-0 flex-1 wrap-anywhere">{entry.text}</span>
                  <span className="shrink-0 text-xs tabular-nums text-fg-3">{entry.timestamp}</span>
                </li>
              );
            })}
          </ol>
        )}
      </Section>

      <Section title="Comments" aside={commentCount ? `${commentCount} ${commentCount === 1 ? 'comment' : 'comments'}` : undefined}>
        <ol className="space-y-3">
          {(item.comments ?? []).map((entry) => {
            const author = getUser(entry.authorId);
            return (
              <li key={entry.id} className="flex gap-2.5">
                <UserAvatar user={author} size="xs" className="mt-0.5" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-2">
                    <span className="truncate text-[13px] font-medium text-foreground">{author.name}</span>
                    <span className="shrink-0 text-xs tabular-nums text-fg-3">{entry.timestamp}</span>
                  </div>
                  <p className="mt-0.5 wrap-anywhere text-sm leading-relaxed text-fg-2">{entry.content}</p>
                </div>
              </li>
            );
          })}
        </ol>
        <form onSubmit={submit} className="mt-3 flex items-end gap-2 rounded-lg p-2 shadow-[inset_0_0_0_1px_var(--border)] focus-within:shadow-[inset_0_0_0_1px_var(--ring)]">
          <textarea
            ref={textareaRef}
            value={comment}
            disabled={readOnly}
            onChange={(event) => setComment(event.target.value)}
            onKeyDown={(event) => {
              if (isEnterToSend(event)) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
            rows={1}
            placeholder="Write a comment…"
            aria-label="Comment"
            className="min-h-8 min-w-0 flex-1 resize-none bg-transparent px-1 py-1 text-sm text-foreground placeholder:text-fg-3 focus:outline-none disabled:opacity-50"
          />
          <button
            type="submit"
            disabled={readOnly || !comment.trim()}
            aria-label="Post comment"
            className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground transition-[opacity,transform] duration-150 active:scale-[0.94] disabled:bg-muted disabled:text-fg-3 max-md:h-11 max-md:w-11 cursor-pointer disabled:cursor-default"
          >
            <ArrowUp className="h-4 w-4" />
          </button>
        </form>
        <p ref={announcer} role="status" className="sr-only" />
      </Section>
    </>
  );
};
