import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp } from 'lucide-react';
import { MarkdownView } from '../../../components/markdown/MarkdownView';
import type { MarkdownMention } from '../../../components/markdown/types';
import { activeMentionIds, pruneMentions } from '../../../components/mentions/mentionAt';
import { SharedMentionTextarea } from '../../../components/mentions/MentionTextarea';
import { UserAvatar } from '../../../components/ui/UserAvatar';
import { focusLost } from '../../../lib/focusLost';
import type { TaskComment, TaskItem, TaskProject, Team, UserProfile } from '../../../types/achilles';
import { Section } from '../taskDetailParts';
import { useCommentDraft } from '../taskDrafts';
import { mergeActivity } from './activityFeed';
import { demoWorkMentionCandidates } from './demoMentionCandidates';
import { useDemoWorkImages } from './useDemoWorkImages';

export interface InspectorActivityProps {
  item: TaskItem;
  currentUser: UserProfile;
  users: readonly UserProfile[];
  projects: readonly TaskProject[];
  teams: readonly Team[];
  getUser: (id: string) => UserProfile;
  readOnly: boolean;
  /** Left out inside the Activity tab, whose name already says it. */
  heading?: boolean;
  /** Returns false when posting failed, keeping the typed text and mentions intact. */
  onComment: (content: string, mentionIds: string[]) => boolean;
}

export const InspectorActivity: React.FC<InspectorActivityProps> = ({
  item,
  currentUser,
  users,
  projects,
  teams,
  getUser,
  readOnly,
  heading = true,
  onComment,
}) => {
  const [draft, setDraft, clearDraft] = useCommentDraft(item.id);
  const { text: comment, mentions: pickedMentions } = draft;
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [error, setError] = useState('');
  const commentCount = item.comments?.length ?? 0;
  const { images } = useDemoWorkImages();
  const feed = useMemo(() => mergeActivity(item.activityLog, item.comments), [item.activityLog, item.comments]);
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

  const mentionsFor = (entry: TaskComment): MarkdownMention[] =>
    (entry.mentionIds ?? [])
      .map((id) => {
        const person = users.find((u) => u.id === id);
        return person ? { id: person.id, name: person.name } : null;
      })
      .filter((m): m is MarkdownMention => m !== null);

  return (
    <>
      <ActivityHeading heading={heading} count={feed.length}>
        {feed.length === 0 ? (
          <p className="text-xs text-fg-3">No activity yet.</p>
        ) : (
          <ol className="space-y-3" aria-label="Activity">
            {feed.map((row) => {
              if (row.kind === 'history') {
                const entry = row.entry;
                const actor = getUser(entry.actorId);
                return (
                  <li key={`h-${entry.id}`} className="flex items-start gap-2 text-[13px] text-fg-2">
                    <UserAvatar user={actor} size="xs" className="mt-0.5" />
                    <span className="min-w-0 flex-1 wrap-anywhere">
                      {/* Most saved lines already name the person ("Reported by Alex Morgan"). */}
                      {!entry.text.includes(actor.name) && <span className="font-medium text-foreground">{actor.name} </span>}
                      {entry.text}
                      <span className="text-xs tabular-nums text-fg-3"> · {entry.timestamp}</span>
                    </span>
                  </li>
                );
              }
              const entry = row.entry;
              const author = getUser(entry.authorId);
              return (
                <li key={`c-${entry.id}`} className="flex gap-2.5">
                  <UserAvatar user={author} size="xs" className="mt-0.5" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline gap-2">
                      <span className="truncate text-[13px] font-medium text-foreground">{author.name}</span>
                      <span className="shrink-0 text-xs tabular-nums text-fg-3">{entry.timestamp}</span>
                    </div>
                    <MarkdownView
                      source={entry.content}
                      images={images}
                      mentions={mentionsFor(entry)}
                      className="mt-0.5 text-fg-2"
                    />
                  </div>
                </li>
              );
            })}
          </ol>
        )}
        {error && (
          <p role="alert" className="cal-tone-red mt-2 rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]">
            {error}
          </p>
        )}
        <form
          ref={formRef}
          onSubmit={submit}
          className="relative mt-3 flex items-end gap-2 rounded-lg p-2 shadow-[inset_0_0_0_1px_var(--border)] focus-within:shadow-[inset_0_0_0_1px_var(--ring)]"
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
            listClassName="absolute bottom-full left-0 z-30 mb-1"
            className="my-auto max-h-48 min-w-0 flex-1 resize-none bg-transparent px-1 py-1 text-base leading-6 text-foreground placeholder:text-fg-3 focus:outline-none disabled:opacity-50 md:py-1.5 md:text-sm md:leading-5"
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
      </ActivityHeading>
    </>
  );
};

/** Comments and history are one feed: a single Activity heading, or none inside the Activity tab. */
const ActivityHeading: React.FC<{ heading: boolean; count: number; children: React.ReactNode }> = ({ heading, count, children }) =>
  heading ? (
    <Section title="Activity" aside={count ? String(count) : undefined}>
      {children}
    </Section>
  ) : (
    <section className="mt-5">{children}</section>
  );
