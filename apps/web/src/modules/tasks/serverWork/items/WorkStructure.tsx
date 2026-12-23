import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { formatMutationError } from '../../../../api/errors';
import type { WorkItemDetail, WorkItemSummary } from '../../../../api/clients/work/items';
import { cn } from '../../../../lib/cn';
import { inputClass } from '../../registryWork/formStyles';
import { Prop, Section } from '../../taskDetailParts';
import { useWorkApi, useIdempotencyKey, isWorkConflict } from './api';
import type { WorkRef } from './queries';
import { WorkStatusBadge } from './ItemBits';

export interface WorkStructureProps {
  detail: WorkItemDetail;
  items: readonly WorkItemSummary[];
  getRef: (id: string | null | undefined) => WorkRef | undefined;
  onOpen: (id: string) => void;
  onAddChild: () => void;
}

function descendantIds(detail: WorkItemDetail, items: readonly WorkItemSummary[]): Set<string> {
  const children = new Map<string, string[]>();
  for (const item of items) {
    if (!item.parentId) continue;
    const list = children.get(item.parentId);
    if (list) list.push(item.id);
    else children.set(item.parentId, [item.id]);
  }
  const seen = new Set<string>([detail.id, ...detail.childIds]);
  const queue = [...detail.childIds];
  while (queue.length > 0) {
    const id = queue.shift()!;
    for (const child of children.get(id) ?? []) {
      if (!seen.has(child)) {
        seen.add(child);
        queue.push(child);
      }
    }
  }
  return seen;
}

export const WorkStructure: React.FC<WorkStructureProps> = ({
  detail,
  items,
  getRef,
  onOpen,
  onAddChild,
}) => {
  const api = useWorkApi();
  const keys = useIdempotencyKey();
  const [pendingParent, setPendingParent] = useState(detail.parentId ?? '');
  const baselineRef = useRef(detail.parentId ?? '');
  const itemRef = useRef(detail.id);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (detail.id !== itemRef.current || pendingParent === baselineRef.current) {
      setPendingParent(detail.parentId ?? '');
    }
    itemRef.current = detail.id;
    baselineRef.current = detail.parentId ?? '';
    // Keep an unsaved parent choice while the same item is refreshed.
  }, [detail.id, detail.parentId]);

  const mutation = useMutation({
    mutationFn: (input: { expectedVersion: number; parentId: string | null; key: string }) =>
      api.items.reparentWorkItem(
        detail.id,
        { expectedVersion: input.expectedVersion, parentId: input.parentId },
        { idempotencyKey: input.key },
      ),
  });

  const descendants = useMemo(() => descendantIds(detail, items), [detail, items]);
  const parentCandidates = useMemo(
    () =>
      items.filter((candidate) => {
        if (candidate.id === detail.id || descendants.has(candidate.id)) return false;
        if ((candidate.projectId ?? null) !== (detail.projectId ?? null)) return false;
        if (candidate.typeKey === 'approval') return false;
        if (
          (candidate.category === 'done' || candidate.category === 'declined') &&
          candidate.typeKey !== 'epic'
        ) {
          return false;
        }
        return true;
      }),
    [items, detail.id, detail.projectId, descendants],
  );

  const parentRef = getRef(detail.parentId);
  const parentInList = parentCandidates.some((candidate) => candidate.id === pendingParent);
  const canReparent = detail.capabilities.canReparent && !detail.isArchived;
  const dirty = (pendingParent || null) !== (detail.parentId ?? null);
  const canAddChild = detail.capabilities.canPromoteChecklist && !detail.isArchived;
  const done = detail.childDoneCount;
  const total = detail.childTotalCount;
  const percent = total > 0 ? Math.round((done / total) * 100) : 0;

  const saveParent = async () => {
    if (mutation.isPending) return;
    if (!canReparent) {
      setError(
        detail.typeKey === 'epic'
          ? 'An epic stays at the top level.'
          : 'You cannot change the parent of this work.',
      );
      return;
    }
    setError('');
    setNotice('');
    const body = { expectedVersion: detail.version, parentId: pendingParent || null };
    try {
      const updated = await mutation.mutateAsync({ ...body, key: keys.keyFor(body) });
      keys.reset();
      api.putDetail(updated);
      await api.invalidate();
      setPendingParent(updated.parentId ?? '');
      baselineRef.current = updated.parentId ?? '';
      setNotice('Parent updated.');
    } catch (caught) {
      if (isWorkConflict(caught)) {
        await api.invalidate();
        setError(
          `${formatMutationError(caught)} Latest values were loaded; review the parent and try again.`,
        );
      } else {
        setError(formatMutationError(caught));
      }
    }
  };

  return (
    <Section title="Parent & children">
      <dl className="grid grid-cols-[112px_minmax(0,1fr)] gap-x-3 gap-y-0.5">
        <Prop label="Parent">
          <select
            aria-label="Parent"
            value={pendingParent}
            disabled={!canReparent || mutation.isPending}
            onChange={(event) => {
              setPendingParent(event.target.value);
              setError('');
              setNotice('');
            }}
            className={cn(inputClass, 'h-8 max-md:h-11')}
          >
            <option value="">No parent</option>
            {pendingParent && !parentInList && (
              <option value={pendingParent}>
                {parentRef?.available
                  ? `${parentRef.key ?? ''} ${parentRef.title ?? ''}`.trim()
                  : parentRef?.loading
                    ? 'Loading…'
                    : 'Current parent'}
              </option>
            )}
            {parentCandidates.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.key} · {candidate.title}
              </option>
            ))}
          </select>
        </Prop>
      </dl>
      {detail.typeKey === 'epic' && (
        <p className="mt-1 text-xs text-fg-3">An epic stays at the top level.</p>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {dirty && canReparent && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={mutation.isPending}
            onClick={() => void saveParent()}
            className="max-md:h-11"
          >
            {mutation.isPending ? 'Saving…' : 'Save parent'}
          </Button>
        )}
        {detail.parentId && parentRef?.available && (
          <button
            type="button"
            onClick={() => onOpen(detail.parentId!)}
            className="text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
          >
            Open parent {parentRef.key ?? parentRef.title}
          </button>
        )}
      </div>
      {error && (
        <p
          role="alert"
          className="cal-tone-red mt-2 rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
        >
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="mt-1.5 text-xs text-fg-2">
          {notice}
        </p>
      )}

      <div className="mt-4 flex items-center justify-between gap-2">
        <h4 className="text-xs font-semibold text-fg-2">
          {detail.typeKey === 'epic' ? 'Epic child work' : 'Child work'}
        </h4>
        {canAddChild && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onAddChild}
            className="max-md:h-11"
          >
            <Plus className="h-3.5 w-3.5" />
            Add child
          </Button>
        )}
      </div>
      {total > 0 && <div className="mt-2 flex items-center gap-2 text-xs text-fg-3">
        <div
          className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-label="Child progress"
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuenow={done}
        >
          <div
            className="h-full rounded-full bg-ok transition-[width] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none"
            style={{ width: `${percent}%` }}
          />
        </div>
        <span className="shrink-0 tabular-nums">
          {done} of {total} done
        </span>
      </div>}
      {detail.childIds.length > 0 ? (
        <ul className="mt-1.5 space-y-0.5">
          {detail.childIds.map((childId) => {
            const child = getRef(childId);
            if (!child?.available) {
              return (
                <li key={childId} className="px-1.5 py-1.5 text-xs text-fg-3">
                  {child?.loading ? 'Loading child work…' : 'Unavailable child work'}
                </li>
              );
            }
            return (
              <li key={childId}>
                <button
                  type="button"
                  onClick={() => onOpen(childId)}
                  className="flex min-h-9 w-full items-center gap-2 rounded-md px-1.5 text-left text-[13px] transition-colors duration-150 hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11 cursor-pointer"
                >
                  <span className="shrink-0 text-xs tabular-nums text-fg-3">{child.key ?? '—'}</span>
                  <span
                    className={cn(
                      'min-w-0 flex-1 truncate',
                      child.category === 'done' || child.category === 'declined'
                        ? 'text-fg-3 line-through decoration-border'
                        : 'text-foreground',
                    )}
                  >
                    {child.title}
                  </span>
                  {child.typeKey && child.category && (
                    <WorkStatusBadge typeKey={child.typeKey} category={child.category} />
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="mt-2 text-xs text-fg-3">
          {detail.typeKey === 'epic'
            ? 'No child work yet. An empty epic stays To do.'
            : 'No child work yet.'}
        </p>
      )}
      {canReparent && !canAddChild && detail.capabilities.canEdit && (
        <p className="mt-2 text-[11px] text-fg-3">
          Child work is unavailable at this depth or state.
        </p>
      )}
    </Section>
  );
};
