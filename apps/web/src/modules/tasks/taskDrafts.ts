import { useCallback, useEffect, useState } from 'react';
import type { MentionPerson } from '../../components/mentions/mentionAt';
import { registerStoreReset } from '../../store/resetRegistry';

export interface CommentDraft {
  text: string;
  mentions: MentionPerson[];
}

const EMPTY_COMMENT_DRAFT: CommentDraft = { text: '', mentions: [] };

/** Text typed but not sent, per task and field, so closing a task and opening it again keeps it. */
const drafts = new Map<string, string>();
const commentDrafts = new Map<string, CommentDraft>();
registerStoreReset(() => {
  drafts.clear();
  commentDrafts.clear();
});

export function useTaskDraft(taskId: string, field: 'comment' | 'subtask') {
  const key = `${taskId}:${field}`;
  const [state, setState] = useState<{ key: string; text: string }>(() => ({
    key,
    text: drafts.get(key) ?? '',
  }));
  const text = state.key === key ? state.text : (drafts.get(key) ?? '');

  useEffect(() => {
    setState({ key, text: drafts.get(key) ?? '' });
  }, [key]);

  const set = useCallback(
    (next: string) => {
      if (next) drafts.set(key, next);
      else drafts.delete(key);
      setState({ key, text: next });
    },
    [key],
  );
  return [text, set] as const;
}

/** Keeps a work item's unsent comment text and picked mentions together across item switches. */
export function useCommentDraft(taskId: string) {
  const [state, setState] = useState<{ id: string; draft: CommentDraft }>(() => ({
    id: taskId,
    draft: commentDrafts.get(taskId) ?? EMPTY_COMMENT_DRAFT,
  }));
  const current = state.id === taskId ? state.draft : (commentDrafts.get(taskId) ?? EMPTY_COMMENT_DRAFT);

  useEffect(() => {
    setState({ id: taskId, draft: commentDrafts.get(taskId) ?? EMPTY_COMMENT_DRAFT });
  }, [taskId]);

  const setDraft = useCallback(
    (updater: CommentDraft | ((prev: CommentDraft) => CommentDraft)) => {
      const prev = commentDrafts.get(taskId) ?? EMPTY_COMMENT_DRAFT;
      const next = typeof updater === 'function' ? updater(prev) : updater;
      if (next.text || next.mentions.length > 0) {
        commentDrafts.set(taskId, next);
      } else {
        commentDrafts.delete(taskId);
      }
      setState({ id: taskId, draft: next });
    },
    [taskId],
  );

  const clearDraft = useCallback(() => {
    commentDrafts.delete(taskId);
    setState({ id: taskId, draft: EMPTY_COMMENT_DRAFT });
  }, [taskId]);

  return [current, setDraft, clearDraft] as const;
}
