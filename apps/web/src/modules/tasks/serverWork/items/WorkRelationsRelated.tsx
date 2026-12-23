import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Button } from '../../../../components/ui/button';
import { formatMutationError, isRefused } from '../../../../api/errors';
import type {
  ReplaceWorkLinks,
  WorkItemDetail,
  WorkItemSummary,
} from '../../../../api/clients/work/items';
import { useAchilles } from '../../../../store/AchillesContext';
import { inputClass } from '../../registryWork/formStyles';
import { useWorkApi, useWorkScope, isWorkConflict } from './api';
import { flattenPages, type WorkRef } from './queries';
import {
  buildLinkReplacement,
  canManageWorkLinks,
  conflictRefreshMessage,
  invalidateWorkScope,
  withoutId,
  withUniqueId,
  workLinksReadOnlyReason,
} from './workRelationLinks';
import { useRelationItemSearch } from './workRelationQueries';

export interface WorkRelationsRelatedProps {
  detail: WorkItemDetail;
  getRef: (id: string | null | undefined) => WorkRef | undefined;
  onOpen: (id: string) => void;
}

export const WorkRelationsRelated: React.FC<WorkRelationsRelatedProps> = ({
  detail,
  getRef,
  onOpen,
}) => {
  const api = useWorkApi();
  const app = useAchilles();
  const scope = useWorkScope();
  const actorKey = `${scope.epoch}:${scope.orgId}:${scope.userId}`;
  const canManage = canManageWorkLinks(detail, app.currentUser.orgRole);
  const readOnlyReason = workLinksReadOnlyReason(detail, app.currentUser.orgRole);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [conflict, setConflict] = useState(false);
  const itemRef = useRef(detail.id);
  const actorRef = useRef(actorKey);

  useEffect(() => {
    if (detail.id === itemRef.current && actorKey === actorRef.current) return;
    itemRef.current = detail.id;
    actorRef.current = actorKey;
    setQuery('');
    setError('');
    setNotice('');
    setConflict(false);
  }, [detail.id, actorKey]);

  const searching = query.trim() !== '';
  const search = useRelationItemSearch(query, canManage && searching);
  const results = useMemo(
    () => flattenPages<WorkItemSummary>(search.data?.pages ?? []),
    [search.data],
  );
  const candidates = useMemo(
    () =>
      results.filter(
        (item) => item.id !== detail.id && !detail.relatedIds.includes(item.id),
      ),
    [results, detail.id, detail.relatedIds],
  );

  const mutation = useMutation({
    mutationFn: (input: { itemId: string; body: ReplaceWorkLinks }) =>
      api.items.replaceWorkItemLinks(input.itemId, input.body),
  });

  const replaceRelated = async (nextIds: string[], successNotice: string) => {
    if (mutation.isPending) return;
    if (!canManage) {
      setError(readOnlyReason ?? 'You cannot change related work.');
      return;
    }
    setError('');
    setNotice('');
    try {
      const updated = await mutation.mutateAsync({
        itemId: detail.id,
        body: buildLinkReplacement(detail, { relatedIds: nextIds }),
      });
      api.putDetail(updated);
      await invalidateWorkScope(api.queryClient, api.scope);
      setConflict(false);
      setNotice(successNotice);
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
    setNotice('Latest values loaded. Review your links and try again.');
  };

  const searchDenied = search.isError && isRefused(search.error);
  const searchError = search.isError && !searchDenied ? search.error : null;

  return (
    <div>
      <h4 className="text-xs font-semibold text-fg-2">Related items</h4>
      {detail.relatedIds.length === 0 ? (
        <p className="mt-1 text-xs text-fg-3">No related work.</p>
      ) : (
        <ul aria-label="Related work items" className="mt-1.5 space-y-1">
          {detail.relatedIds.map((relatedId) => {
            const ref = getRef(relatedId);
            const label = ref?.available
              ? `${ref.key ?? ''} ${ref.title ?? ''}`.trim()
              : ref?.loading
                ? 'Loading…'
                : 'Restricted or unavailable item';
            return (
              <li key={relatedId} className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
                {ref?.available ? (
                  <button
                    type="button"
                    onClick={() => onOpen(relatedId)}
                    className="min-h-7 min-w-0 truncate text-left font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11 cursor-pointer"
                  >
                    {label}
                  </button>
                ) : (
                  <span className="min-w-0 truncate text-fg-3">{label}</span>
                )}
                {canManage && ref?.available && (
                  <button
                    type="button"
                    aria-label={`Remove related ${ref.key ?? 'item'}`}
                    disabled={mutation.isPending}
                    onClick={() =>
                      void replaceRelated(
                        withoutId(detail.relatedIds, relatedId),
                        'Related item removed.',
                      )
                    }
                    className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 max-md:min-h-11 cursor-pointer"
                  >
                    Remove
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {!canManage ? (
        <p className="mt-2 text-xs text-fg-3">
          {readOnlyReason ?? 'You cannot change related work for this item.'}
        </p>
      ) : (
        <div className="mt-2 space-y-2">
          <label className="block text-xs font-medium text-muted-foreground">
            <span>Add related items</span>
            <input
              type="search"
              aria-label="Search related work"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setError('');
                setNotice('');
                setConflict(false);
              }}
              placeholder="Search work by key or title"
              className={`${inputClass} mt-1 h-8 max-md:h-11`}
            />
          </label>

          {!searching ? null : searchDenied ? (
            <p
              role="alert"
              className="cal-tone-orange rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
            >
              Related work search is unavailable.
            </p>
          ) : searchError ? (
            <div className="space-y-1.5">
              <p
                role="alert"
                className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
              >
                Could not search work. {formatMutationError(searchError)}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void search.refetch()}
                className="max-md:h-11"
              >
                Retry related search
              </Button>
            </div>
          ) : search.isPending ? (
            <p role="status" className="text-xs text-fg-3">
              Searching work…
            </p>
          ) : candidates.length === 0 ? (
            <p className="text-xs text-fg-3">No matching work to add.</p>
          ) : (
            <ul aria-label="Related work candidates" className="space-y-1">
              {candidates.map((item) => (
                <li
                  key={item.id}
                  className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 px-2 py-1.5 text-xs"
                >
                  <span className="min-w-0 break-words text-fg-2">
                    <span className="tabular-nums text-fg-3">{item.key}</span> · {item.title}
                  </span>
                  <button
                    type="button"
                    aria-label={`Add ${item.key} ${item.title} as related`}
                    disabled={mutation.isPending}
                    onClick={() =>
                      void replaceRelated(
                        withUniqueId(detail.relatedIds, item.id),
                        'Related item added.',
                      )
                    }
                    className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 max-md:min-h-11 cursor-pointer"
                  >
                    Add
                  </button>
                </li>
              ))}
            </ul>
          )}

          {searching && search.hasNextPage && (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={search.isFetchingNextPage || mutation.isPending}
                onClick={() => void search.fetchNextPage()}
                className="max-md:h-11"
              >
                {search.isFetchingNextPage ? 'Loading more work…' : 'Load more work results'}
              </Button>
              {search.isFetchNextPageError && !isRefused(search.error) && (
                <button
                  type="button"
                  onClick={() => void search.fetchNextPage()}
                  className="text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11 cursor-pointer"
                >
                  Retry loading more work
                </button>
              )}
            </div>
          )}
          {searching && (searchError || searchDenied) && results.length > 0 && (
            <p className="text-xs text-fg-3">Showing loaded candidates only.</p>
          )}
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
    </div>
  );
};
