import React, { useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { Checkbox } from '../../../../components/ui/checkbox';
import { formatMutationError } from '../../../../api/errors';
import type { WorkItemDetail } from '../../../../api/clients/work/items';
import { cn } from '../../../../lib/cn';
import { CHECKLIST_MAX_ITEMS, CHECKLIST_MAX_STEP_CHARS } from '../../ChecklistEditor';
import { inputClass } from '../../registryWork/formStyles';
import { Section } from '../../taskDetailParts';
import { useWorkApi, useIdempotencyKey, isWorkConflict, workKeys } from './api';

type ChecklistAction =
  | { kind: 'add'; expectedVersion: number; text: string; key: string }
  | { kind: 'toggle'; expectedVersion: number; entryId: string; isDone: boolean }
  | { kind: 'delete'; expectedVersion: number; entryId: string }
  | { kind: 'promote'; expectedVersion: number; entryId: string; key: string };

export interface WorkChecklistProps {
  detail: WorkItemDetail;
  onOpen: (id: string) => void;
}

export const WorkChecklist: React.FC<WorkChecklistProps> = ({ detail, onOpen }) => {
  const api = useWorkApi();
  const keys = useIdempotencyKey();
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    setText('');
    setError('');
    setNotice('');
  }, [detail.id]);

  const mutation = useMutation({
    mutationFn: async (action: ChecklistAction) => {
      if (action.kind === 'add') {
        return api.items.addWorkItemChecklistEntry(
          detail.id,
          { expectedVersion: action.expectedVersion, text: action.text },
          { idempotencyKey: action.key },
        );
      }
      if (action.kind === 'toggle') {
        return api.items.patchWorkItemChecklistEntry(detail.id, action.entryId, {
          expectedVersion: action.expectedVersion,
          isDone: action.isDone,
        });
      }
      if (action.kind === 'delete') {
        return api.items.deleteWorkItemChecklistEntry(
          detail.id,
          action.entryId,
          action.expectedVersion,
        );
      }
      return api.items.promoteWorkItemChecklistEntry(
        detail.id,
        action.entryId,
        { expectedVersion: action.expectedVersion },
        { idempotencyKey: action.key },
      );
    },
  });

  const handleError = async (caught: unknown) => {
    if (isWorkConflict(caught)) {
      await api.invalidate();
      setError(
        `${formatMutationError(caught)} Latest values were loaded; review before retrying.`,
      );
    } else {
      setError(formatMutationError(caught));
    }
  };

  const addStep = async (event: React.FormEvent) => {
    event.preventDefault();
    if (mutation.isPending) return;
    const trimmed = text.trim();
    if (!trimmed) {
      setError('Enter a checklist step.');
      return;
    }
    if (detail.checklist.length >= CHECKLIST_MAX_ITEMS) {
      setError(`Use at most ${CHECKLIST_MAX_ITEMS} checklist steps.`);
      return;
    }
    if (trimmed.length > CHECKLIST_MAX_STEP_CHARS) {
      setError(`Use 1 to ${CHECKLIST_MAX_STEP_CHARS} characters for a checklist step.`);
      return;
    }
    setError('');
    setNotice('');
    try {
      const body = { expectedVersion: detail.version, text: trimmed };
      await mutation.mutateAsync({ kind: 'add', ...body, key: keys.keyFor(body) });
      keys.reset();
      await api.invalidate();
      setText('');
      setNotice('Checklist step added.');
    } catch (caught) {
      await handleError(caught);
    }
  };

  const toggleStep = async (entryId: string, isDone: boolean) => {
    if (mutation.isPending) return;
    setError('');
    setNotice('');
    try {
      await mutation.mutateAsync({
        kind: 'toggle',
        expectedVersion: detail.version,
        entryId,
        isDone,
      });
      await api.invalidate();
    } catch (caught) {
      await handleError(caught);
    }
  };

  const deleteStep = async (entryId: string) => {
    if (mutation.isPending) return;
    setError('');
    setNotice('');
    try {
      await mutation.mutateAsync({
        kind: 'delete',
        expectedVersion: detail.version,
        entryId,
      });
      await api.invalidate();
      setNotice('Checklist step removed.');
    } catch (caught) {
      await handleError(caught);
    }
  };

  const promoteStep = async (entryId: string) => {
    if (mutation.isPending) return;
    setError('');
    setNotice('');
    try {
      const body = { expectedVersion: detail.version };
      const child = (await mutation.mutateAsync({
        kind: 'promote',
        entryId,
        ...body,
        key: keys.keyFor({ ...body, entryId }),
      })) as WorkItemDetail;
      keys.reset();
      if (child && child.id) {
        api.queryClient.setQueryData(workKeys.detail(api.scope, child.id), child);
      }
      await api.invalidate();
      setNotice(`Promoted to ${child?.key ?? 'child work'}.`);
    } catch (caught) {
      await handleError(caught);
    }
  };

  const done = detail.checklist.filter((entry) => entry.isDone).length;
  const total = detail.checklist.length;
  const canEdit = detail.capabilities.canEdit && !detail.isArchived;
  const canPromote = detail.capabilities.canPromoteChecklist && !detail.isArchived;

  return (
    <Section title="Checklist" aside={total ? `${done} of ${total}` : undefined}>
      {error && (
        <p
          role="alert"
          className="cal-tone-red mb-2 rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
        >
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="mb-2 text-xs text-fg-2">
          {notice}
        </p>
      )}
      {detail.checklist.length === 0 ? (
        <p className="text-xs text-fg-3">No checklist steps yet.</p>
      ) : (
        <ul className="space-y-1">
          {detail.checklist.map((entry) => (
            <li
              key={entry.id}
              className="flex min-h-9 flex-wrap items-center gap-2 rounded-md px-0.5 max-md:min-h-11"
            >
              <Checkbox
                checked={entry.isDone}
                disabled={!canEdit || !!entry.promotedItemId || mutation.isPending}
                onCheckedChange={(checked) => void toggleStep(entry.id, checked)}
                aria-label={entry.text}
              />
              <span
                className={cn(
                  'min-w-0 flex-1 truncate text-sm',
                  entry.isDone
                    ? 'text-fg-3 line-through decoration-border'
                    : 'text-foreground',
                )}
              >
                {entry.text}
              </span>
              {entry.promotedItemId ? (
                <button
                  type="button"
                  onClick={() => onOpen(entry.promotedItemId!)}
                  className="shrink-0 text-xs font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
                >
                  Open promoted work
                </button>
              ) : (
                <>
                  {!entry.isDone && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-label={`Promote ${entry.text}`}
                      disabled={!canPromote || mutation.isPending}
                      onClick={() => void promoteStep(entry.id)}
                      className="h-7 px-2 text-xs max-md:h-11"
                    >
                      Promote
                    </Button>
                  )}
                  {canEdit && (
                    <button
                      type="button"
                      aria-label={`Delete step ${entry.text}`}
                      disabled={mutation.isPending}
                      onClick={() => void deleteStep(entry.id)}
                      className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-fg-3 hover:bg-hover hover:text-error focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 max-md:w-11 cursor-pointer disabled:opacity-50"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {canEdit && (
        <form onSubmit={addStep} className="mt-2 flex flex-wrap items-center gap-2">
          <input
            aria-label="Add step"
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              setError('');
            }}
            placeholder="Add a checklist step"
            className={`${inputClass} min-w-0 flex-1`}
          />
          <Button
            type="submit"
            variant="outline"
            size="sm"
            disabled={mutation.isPending || !text.trim()}
            className="max-md:h-11"
          >
            Add
          </Button>
        </form>
      )}
    </Section>
  );
};
