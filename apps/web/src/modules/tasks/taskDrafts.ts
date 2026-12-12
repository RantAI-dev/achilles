import { useState } from 'react';
import { registerStoreReset } from '../../store/resetRegistry';

/** Text typed but not sent, per task and field, so closing a task and opening it again keeps it. */
const drafts = new Map<string, string>();
registerStoreReset(() => drafts.clear());

export function useTaskDraft(taskId: string, field: 'comment' | 'subtask') {
  const key = `${taskId}:${field}`;
  const [text, setText] = useState(() => drafts.get(key) ?? '');
  const set = (next: string) => {
    if (next) drafts.set(key, next);
    else drafts.delete(key);
    setText(next);
  };
  return [text, set] as const;
}
