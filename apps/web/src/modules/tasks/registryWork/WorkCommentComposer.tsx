import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp } from 'lucide-react';
import { activeMentionIds, pruneMentions } from '../../../components/mentions/mentionAt';
import { SharedMentionTextarea } from '../../../components/mentions/MentionTextarea';
import { cn } from '../../../lib/cn';
import { focusLost } from '../../../lib/focusLost';
import type { TaskItem, TaskProject, Team, UserProfile } from '../../../types/achilles';
import { PHONE_GLASS } from '../../chat/phoneRoom';
import { useCommentDraft } from '../taskDrafts';
import { demoWorkMentionCandidates } from './demoMentionCandidates';

export interface WorkCommentComposerProps {
  item: TaskItem;
  currentUser: UserProfile;
  users: readonly UserProfile[];
  projects: readonly TaskProject[];
  teams: readonly Team[];
  readOnly: boolean;
  /** True when docked in PhoneTaskPage's bottom footer slot. */
  docked?: boolean;
  /** Returns false when posting failed, keeping the typed text and mentions intact. */
  onComment: (content: string, mentionIds: string[]) => boolean;
}

export const WorkCommentComposer: React.FC<WorkCommentComposerProps> = ({
  item,
  currentUser,
  users,
  projects,
  teams,
  readOnly,
  docked = false,
  onComment,
}) => {
  const [draft, setDraft, clearDraft] = useCommentDraft(item.id);
  const { text: comment, mentions: pickedMentions } = draft;
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [error, setError] = useState('');
  const commentCount = item.comments?.length ?? 0;
  const announcer = useRef<HTMLParagraphElement>(null);
  const submittingRef = useRef(false);
  const postedFrom = useRef<number | null>(null);
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    setMentionQuery(null);
    setError('');
    submittingRef.current = false;
  }, [item.id]);

  // Release the double-submit guard once React commits the cleared draft.
  useLayoutEffect(() => {
    if (!comment) submittingRef.current = false;
  }, [comment]);

  // Clearing the draft disables the button that was pressed, so the focus would fall to the page.
  useEffect(() => {
    if (postedFrom.current === null || commentCount <= postedFrom.current) return;
    postedFrom.current = null;
    const form = formRef.current;
    if (focusLost() || form?.contains(document.activeElement)) form?.querySelector('textarea')?.focus({ preventScroll: true });
  }, [commentCount]);

  const candidates = useMemo(
    () => demoWorkMentionCandidates(item, currentUser, users, projects, teams, mentionQuery),
    [item, currentUser, users, projects, teams, mentionQuery],
  );

  // On a phone, read-only items never mount the docked composer (gated by canComment).
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (submittingRef.current) return;
    const trimmed = comment.trim();
    if (!trimmed || readOnly) return;
    if (trimmed.length > 10_000) {
      setError('Keep comments under 10,000 characters.');
      return;
    }
    submittingRef.current = true;
    const mentionIds = activeMentionIds(trimmed, pickedMentions);
    const ok = onComment(trimmed, mentionIds);
    if (!ok) {
      submittingRef.current = false;
      setError('Could not post comment. Your text was kept.');
      return;
    }
    postedFrom.current = commentCount;
    setError('');
    clearDraft();
    setMentionQuery(null);
    if (announcer.current) announcer.current.textContent = `Comment posted. ${commentCount + 1} in all.`;
  };

  const body = (
    <>
      {error && (
        <p
          role="alert"
          className={cn(
            'cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]',
            docked ? 'mb-2' : 'mt-2',
          )}
        >
          {error}
        </p>
      )}
      <form
        ref={formRef}
        onSubmit={submit}
        className={cn(
          'relative flex items-end gap-2',
          docked
            ? cn('rounded-[23px] bg-muted p-1 pl-3 focus-within:ring-2 focus-within:ring-ring', PHONE_GLASS)
            : 'mt-3 rounded-lg p-2 shadow-[inset_0_0_0_1px_var(--border)] focus-within:shadow-[inset_0_0_0_1px_var(--ring)]',
        )}
      >
        <SharedMentionTextarea
          value={comment}
          disabled={readOnly}
          people={candidates}
          loading={false}
          onQueryChange={setMentionQuery}
          onText={(next, picked) => {
            setDraft((prev) => {
              const combined = picked
                ? [...prev.mentions.filter((p) => p.id !== picked.id), picked]
                : prev.mentions;
              return {
                text: next,
                mentions: pruneMentions(next, combined),
              };
            });
            setError('');
          }}
          onKeyDown={(event) => {
            if (event.repeat || event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
          rows={1}
          placeholder="Write a comment… Use @ to mention"
          aria-label="Comment"
          listClassName={cn('absolute bottom-full left-0 z-30', docked ? 'mb-2' : 'mb-1')}
          className={cn(
            'my-auto max-h-48 min-w-0 flex-1 resize-none bg-transparent text-base leading-6 text-foreground placeholder:text-fg-3 focus:outline-none disabled:opacity-50',
            docked ? 'py-2' : 'px-1 py-1 md:py-1.5 md:text-sm md:leading-5',
          )}
        />
        <button
          type="submit"
          disabled={readOnly || !comment.trim()}
          aria-label="Post comment"
          className={cn(
            'grid shrink-0 place-items-center rounded-full bg-primary text-primary-foreground transition-[opacity,transform] duration-150 active:scale-[0.94] disabled:bg-muted disabled:text-fg-3 cursor-pointer disabled:cursor-default',
            docked ? 'h-11 w-11' : 'h-8 w-8 max-md:h-11 max-md:w-11',
          )}
        >
          <ArrowUp className="h-4 w-4" />
        </button>
      </form>
      <p ref={announcer} role="status" className="sr-only" />
    </>
  );

  if (!docked) return body;

  return (
    <div className="bg-linear-to-t from-background from-40% to-transparent px-3 pt-3 pb-[max(env(safe-area-inset-bottom),16px)]">
      {body}
    </div>
  );
};
