import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ArrowUp } from 'lucide-react';
import { MarkdownView } from '../../../../components/markdown/MarkdownView';
import type { MarkdownMention } from '../../../../components/markdown/types';
import { activeMentionIds, pruneMentions } from '../../../../components/mentions/mentionAt';
import { SharedMentionTextarea } from '../../../../components/mentions/MentionTextarea';
import { PersonAvatar } from '../../../../components/profile/PersonAvatar';
import { Button } from '../../../../components/ui/button';
import { LoadMoreFooter } from '../../../../components/ui/LoadMoreFooter';
import { formatMutationError } from '../../../../api/errors';
import type { NewWorkComment, WorkItemDetail } from '../../../../api/clients/work/items';
import { Section } from '../../taskDetailParts';
import { useCommentDraft } from '../../taskDrafts';
import { useWorkApi, useIdempotencyKey, isWorkConflict, isWorkRefused } from './api';
import { useWorkComments, useWorkMentionCandidates } from './queries';
import { personById, type PersonOption } from './people';
import { formatDateTime } from './labels';
import { useUnknownName } from '../unknownName';
import { useServerItemImages } from './useServerWorkImages';

export interface WorkCommentsProps {
  detail: WorkItemDetail;
  people: readonly PersonOption[];
}

export const WorkComments: React.FC<WorkCommentsProps> = ({ detail, people }) => {
  const api = useWorkApi();
  const keys = useIdempotencyKey();
  const unknown = useUnknownName();
  const commentsQuery = useWorkComments(detail.id, true);
  const [draft, setDraft, clearDraft] = useCommentDraft(detail.id);
  const { text: comment, mentions: pickedMentions } = draft;
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const submittingRef = useRef(false);
  // Remember candidate names we saw so newly posted mentions highlight even if absent from `people`.
  const seenNamesRef = useRef(new Map<string, string>());
  const images = useServerItemImages(detail.id);
  for (const picked of pickedMentions) {
    seenNamesRef.current.set(picked.id, picked.displayName);
  }

  const resetKey = keys.reset;
  useEffect(() => {
    setMentionQuery(null);
    setError('');
    setNotice('');
    submittingRef.current = false;
    resetKey();
  }, [detail.id, resetKey]);

  const { people: candidates, loading: candidatesLoading } = useWorkMentionCandidates(
    detail.id,
    mentionQuery,
  );
  for (const candidate of candidates) {
    seenNamesRef.current.set(candidate.id, candidate.displayName);
  }

  const comments = useMemo(
    () => commentsQuery.data?.pages.flatMap((page) => page.data) ?? [],
    [commentsQuery.data],
  );

  const mutation = useMutation({
    mutationFn: ({ body, key }: { body: NewWorkComment; key: string }) =>
      api.items.createWorkItemComment(detail.id, body, { idempotencyKey: key }),
  });

  const canComment = detail.capabilities.canComment && !detail.isArchived;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submittingRef.current || mutation.isPending) return;
    if (!canComment) {
      setError('Comments are read-only for this work.');
      return;
    }
    const trimmed = comment.trim();
    if (!trimmed) {
      setError('Write a comment first.');
      return;
    }
    if (trimmed.length > 10_000) {
      setError('Keep comments under 10,000 characters.');
      return;
    }
    const mentionIds = activeMentionIds(trimmed, pickedMentions);
    const payload: NewWorkComment = mentionIds.length > 0 ? { body: trimmed, mentionIds } : { body: trimmed };
    submittingRef.current = true;
    setError('');
    setNotice('');
    try {
      await mutation.mutateAsync({ body: payload, key: keys.keyFor(payload) });
      keys.reset();
      clearDraft();
      setMentionQuery(null);
      await api.invalidate();
      setNotice('Comment posted.');
    } catch (caught) {
      // Keep the typed text and picked mentions so the user can fix or retry.
      if (isWorkConflict(caught)) {
        await api.invalidate();
        setError(
          `${formatMutationError(caught)} Latest values were loaded; review before posting again.`,
        );
      } else {
        setError(formatMutationError(caught));
      }
    } finally {
      submittingRef.current = false;
    }
  };

  const mentionsFor = (ids: readonly string[] | undefined): MarkdownMention[] => {
    if (!ids || ids.length === 0) return [];
    const list: MarkdownMention[] = [];
    for (const id of ids) {
      const name = personById(people, id)?.name ?? seenNamesRef.current.get(id);
      if (name) list.push({ id, name });
    }
    return list;
  };

  const fetchError = commentsQuery.isFetchNextPageError ? commentsQuery.error : null;
  // Lost access hides what was read before; any other failure keeps it.
  const refused = commentsQuery.isError && isWorkRefused(commentsQuery.error);
  const initialError = refused || (commentsQuery.isError && comments.length === 0) ? commentsQuery.error : null;

  return (
    <Section
      title="Comments"
      aside={comments.length && !refused ? `${comments.length} ${comments.length === 1 ? 'comment' : 'comments'}` : undefined}
    >
      {initialError ? (
        <div className="space-y-2">
          <p role="alert" className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]">
            {isWorkRefused(initialError) ? 'Comments are not available.' : formatMutationError(initialError)}
          </p>
          {!isWorkRefused(initialError) && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void commentsQuery.refetch()}
              className="max-md:h-11"
            >
              Retry comments
            </Button>
          )}
        </div>
      ) : commentsQuery.isPending && comments.length === 0 ? (
        <p role="status" className="text-xs text-fg-3">
          Loading comments…
        </p>
      ) : comments.length === 0 ? (
        <p className="text-xs text-fg-3">No comments yet.</p>
      ) : (
        <ol className="space-y-3">
          {comments.map((entry) => {
            const author = personById(people, entry.actorId);
            return (
              <li key={entry.id} className="flex gap-2.5">
                {author ? (
                  <PersonAvatar userId={author.id} name={author.name} size="xs" className="mt-0.5" />
                ) : (
                  <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-muted text-[10px] text-fg-3">
                    ?
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-2">
                    <span className="truncate text-[13px] font-medium text-foreground">
                      {author?.name ?? unknown}
                    </span>
                    <span className="shrink-0 text-xs tabular-nums text-fg-3">
                      {formatDateTime(entry.createdAt)}
                    </span>
                  </div>
                  <MarkdownView
                    source={entry.body}
                    images={images}
                    mentions={mentionsFor(entry.mentionIds)}
                    className="mt-0.5 text-fg-2"
                  />
                </div>
              </li>
            );
          })}
        </ol>
      )}

      <LoadMoreFooter
        hasNextPage={!refused && Boolean(commentsQuery.hasNextPage)}
        loadingMore={commentsQuery.isFetchingNextPage}
        error={fetchError}
        errorMessage={fetchError ? formatMutationError(fetchError) : undefined}
        loadMoreLabel="Load more comments"
        loadingLabel="Loading comments…"
        onLoadMore={() => void commentsQuery.fetchNextPage()}
        className="mt-2 pt-0"
      />

      {error && (
        <p role="alert" className="cal-tone-red mt-2 rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="mt-1.5 text-xs text-fg-2">
          {notice}
        </p>
      )}

      {canComment ? (
        <form
          onSubmit={submit}
          className="relative mt-3 flex items-end gap-2 rounded-lg p-2 shadow-[inset_0_0_0_1px_var(--border)] focus-within:shadow-[inset_0_0_0_1px_var(--ring)]"
        >
          <SharedMentionTextarea
            value={comment}
            disabled={mutation.isPending}
            people={candidates}
            loading={candidatesLoading}
            onQueryChange={setMentionQuery}
            onText={(next, picked) => {
              if (picked) seenNamesRef.current.set(picked.id, picked.displayName);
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
            disabled={mutation.isPending || !comment.trim()}
            aria-label="Post comment"
            className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground transition-[opacity,transform] duration-150 active:scale-[0.94] disabled:bg-muted disabled:text-fg-3 max-md:h-11 max-md:w-11 cursor-pointer disabled:cursor-default"
          >
            <ArrowUp className="h-4 w-4" />
          </button>
        </form>
      ) : (
        <p className="mt-2 text-xs text-fg-3">Comments are read-only for this work.</p>
      )}
    </Section>
  );
};
