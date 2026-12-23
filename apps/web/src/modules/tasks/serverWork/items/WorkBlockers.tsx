import React, { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Button } from '../../../../components/ui/button';
import { formatMutationError } from '../../../../api/errors';
import type {
  ReplaceWorkLinks,
  WorkItemDetail,
  WorkItemSummary,
} from '../../../../api/clients/work/items';
import { inputClass } from '../../registryWork/formStyles';
import { Section } from '../../taskDetailParts';
import { useAchilles } from '../../../../store/AchillesContext';
import { useWorkApi, useWorkScope, isWorkConflict, isGuestUser } from './api';
import type { WorkRef } from './queries';
import { WorkRelations } from './WorkRelations';
import {
  buildLinkReplacement,
  conflictRefreshMessage,
  invalidateWorkScope,
} from './workRelationLinks';

export interface WorkBlockersProps {
  detail: WorkItemDetail;
  items: readonly WorkItemSummary[];
  getRef: (id: string | null | undefined) => WorkRef | undefined;
  onOpen: (id: string) => void;
}

export const WorkBlockers: React.FC<WorkBlockersProps> = ({ detail, items, getRef, onOpen }) => {
  const api = useWorkApi();
  const app = useAchilles();
  const scope = useWorkScope();
  const actorKey = `${scope.epoch}:${scope.orgId}:${scope.userId}`;
  const [addId, setAddId] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [conflict, setConflict] = useState(false);
  const itemRef = useRef(detail.id);
  const actorRef = useRef(actorKey);

  useEffect(() => {
    if (detail.id === itemRef.current && actorKey === actorRef.current) return;
    itemRef.current = detail.id;
    actorRef.current = actorKey;
    setAddId('');
    setError('');
    setNotice('');
    setConflict(false);
  }, [detail.id, actorKey]);

  const mutation = useMutation({
    mutationFn: (input: { itemId: string; body: ReplaceWorkLinks }) =>
      api.items.replaceWorkItemLinks(input.itemId, input.body),
  });

  const canManage =
    detail.capabilities.canManageLinks &&
    !detail.isArchived &&
    !isGuestUser(app.currentUser.orgRole);
  const candidates = items.filter(
    (item) =>
      item.id !== detail.id &&
      item.typeKey !== 'epic' &&
      !detail.blockedByIds.includes(item.id),
  );
  const addInList = candidates.some((item) => item.id === addId);

  const replaceBlockers = async (blockedByIds: string[]) => {
    if (mutation.isPending) return;
    if (!canManage) {
      setError('You cannot change blockers for this work.');
      return;
    }
    setError('');
    setNotice('');
    try {
      const updated = await mutation.mutateAsync({
        itemId: detail.id,
        body: buildLinkReplacement(detail, { blockedByIds }),
      });
      api.putDetail(updated);
      await invalidateWorkScope(api.queryClient, api.scope);
      setConflict(false);
      setAddId('');
      setNotice(blockedByIds.length > detail.blockedByIds.length ? 'Blocker added.' : 'Blocker removed.');
    } catch (caught) {
      if (isWorkConflict(caught)) {
        setConflict(true);
        setError(conflictRefreshMessage(caught));
      } else {
        setConflict(false);
        setError(formatMutationError(caught));
      }
    }
  };

  const refreshLatest = async () => {
    if (mutation.isPending) return;
    await invalidateWorkScope(api.queryClient, api.scope);
    setConflict(false);
    setError('');
    setNotice('Latest values loaded. Review blockers and try again.');
  };

  const blockerRef = (id: string) => {
    const ref = getRef(id);
    if (!ref?.available) return ref?.loading ? 'Loading…' : 'Unavailable item';
    return `${ref.key ?? ''} ${ref.title ?? ''}`.trim();
  };

  return (
    <>
      <Section title="Dependencies">
        {detail.isBlocked && (
          <p className="cal-tone-red text-xs font-medium text-[var(--ce-text)]">
            Blocked by at least one unfinished prerequisite.
          </p>
        )}
        {detail.hasRestrictedBlockers && (
          <p className="mt-1 text-xs text-fg-3">Some prerequisites are restricted.</p>
        )}
        {detail.blockedByIds.length === 0 && !detail.hasRestrictedBlockers ? (
          <p className="text-xs text-fg-3">No prerequisites.</p>
        ) : (
          <ul className="mt-1.5 space-y-1">
            {detail.blockedByIds.map((blockerId) => {
              const ref = getRef(blockerId);
              const label = blockerRef(blockerId);
              return (
                <li key={blockerId} className="flex flex-wrap items-center gap-2 text-xs">
                  {ref?.available ? (
                    <button
                      type="button"
                      onClick={() => onOpen(blockerId)}
                      className="min-h-7 min-w-0 truncate font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11 cursor-pointer"
                    >
                      {label}
                    </button>
                  ) : (
                    <span className="text-fg-3">{ref?.loading ? 'Loading…' : 'Unavailable item'}</span>
                  )}
                  {canManage && (
                    <button
                      type="button"
                      aria-label={`Remove blocker ${ref?.available ? ref.key ?? 'item' : 'unavailable item'}`}
                      disabled={mutation.isPending}
                      onClick={() =>
                        void replaceBlockers(detail.blockedByIds.filter((id) => id !== blockerId))
                      }
                      className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 cursor-pointer"
                    >
                      Remove
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {canManage && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <select
              aria-label="Add blocker"
              value={addId}
              disabled={mutation.isPending || candidates.length === 0}
              onChange={(event) => setAddId(event.target.value)}
              className={`${inputClass} h-8 min-w-0 flex-1 max-md:h-11`}
            >
              <option value="">Choose a prerequisite</option>
              {addId && !addInList && <option value={addId}>Current prerequisite</option>}
              {candidates.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.key} · {item.title}
                </option>
              ))}
            </select>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!addId || mutation.isPending}
              onClick={() => void replaceBlockers([...detail.blockedByIds, addId])}
              className="max-md:h-11"
            >
              Add blocker
            </Button>
          </div>
        )}

        {detail.blockingIds.length > 0 && (
          <div className="mt-3">
            <p className="text-xs text-fg-3">Blocking:</p>
            <ul className="mt-1 flex flex-wrap gap-1.5">
              {detail.blockingIds.map((id) => {
                const ref = getRef(id);
                if (!ref?.available) {
                  return (
                    <li key={id} className="text-xs text-fg-3">
                      {ref?.loading ? 'Loading…' : 'Unavailable item'}
                    </li>
                  );
                }
                return (
                  <li key={id}>
                    <button
                      type="button"
                      onClick={() => onOpen(id)}
                      className="inline-flex h-7 items-center rounded-md border border-border px-2 text-xs text-fg-2 hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 cursor-pointer"
                    >
                      {ref.key ?? ref.title}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {conflict && (
          <div className="mt-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void refreshLatest()}
              className="max-md:h-11"
            >
              Refresh latest
            </Button>
          </div>
        )}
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
      </Section>
      <WorkRelations detail={detail} getRef={getRef} onOpen={onOpen} />
    </>
  );
};
