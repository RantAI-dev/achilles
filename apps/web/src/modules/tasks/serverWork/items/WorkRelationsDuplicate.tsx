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
  duplicateCycleMessage,
  duplicateCyclePath,
  invalidateWorkScope,
  workLinksReadOnlyReason,
} from './workRelationLinks';
import { useRelationItemSearch } from './workRelationQueries';

export interface WorkRelationsDuplicateProps {
  detail: WorkItemDetail;
  getRef: (id: string | null | undefined) => WorkRef | undefined;
  onOpen: (id: string) => void;
}

interface ChosenDraft {
  id: string;
  key: string;
  title: string;
}

export const WorkRelationsDuplicate: React.FC<WorkRelationsDuplicateProps> = ({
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
  const baselineRef = useRef(detail.duplicateOfId ?? '');
  const draftRef = useRef(detail.duplicateOfId ?? '');
  const itemRef = useRef(detail.id);
  const actorRef = useRef(actorKey);
  const [draft, setDraft] = useState(detail.duplicateOfId ?? '');
  const [chosen, setChosen] = useState<ChosenDraft | null>(null);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [conflict, setConflict] = useState(false);
  const [checking, setChecking] = useState(false);
  draftRef.current = draft;

  useEffect(() => {
    const previous = baselineRef.current;
    const switched = detail.id !== itemRef.current || actorKey !== actorRef.current;
    if (switched || draftRef.current === previous) {
      setDraft(detail.duplicateOfId ?? '');
      if (switched) setChosen(null);
    }
    if (switched) {
      setQuery('');
      setError('');
      setNotice('');
      setConflict(false);
      setChecking(false);
    }
    itemRef.current = detail.id;
    actorRef.current = actorKey;
    baselineRef.current = detail.duplicateOfId ?? '';
  }, [detail.id, detail.version, detail.duplicateOfId, actorKey]);

  const searching = query.trim() !== '';
  const search = useRelationItemSearch(query, canManage && searching);
  const results = useMemo(
    () => flattenPages<WorkItemSummary>(search.data?.pages ?? []),
    [search.data],
  );
  const candidates = useMemo(
    () =>
      results.filter(
        (item) => item.id !== detail.id && item.id !== (detail.duplicateOfId ?? null),
      ),
    [results, detail.id, detail.duplicateOfId],
  );

  const mutation = useMutation({
    mutationFn: (input: { itemId: string; body: ReplaceWorkLinks }) =>
      api.items.replaceWorkItemLinks(input.itemId, input.body),
  });

  const current = detail.duplicateOfId ?? '';
  const dirty = draft !== current;

  const choose = (item: WorkItemSummary) => {
    setDraft(item.id);
    setChosen({ id: item.id, key: item.key, title: item.title });
    setError('');
    setNotice('');
    setConflict(false);
  };

  const clearDraft = () => {
    setDraft('');
    setChosen(null);
    setError('');
    setNotice('');
    setConflict(false);
  };

  const submit = async () => {
    if (mutation.isPending || checking) return;
    if (!canManage) {
      setError(readOnlyReason ?? 'You cannot change duplicate links for this work.');
      return;
    }
    const next = draft || null;
    if (next === (detail.duplicateOfId ?? null)) return;
    if (next === detail.id) {
      setError('An item cannot be a duplicate of itself.');
      return;
    }
    setError('');
    setNotice('');
    let candidateLabel: string | undefined;
    if (next) {
      setChecking(true);
      try {
        const path = await duplicateCyclePath(
          (id) => api.items.getWorkItem(id),
          detail.id,
          next,
        );
        if (path) {
          candidateLabel = chosen?.key ?? getRef(next)?.key;
          setError(duplicateCycleMessage(candidateLabel));
          return;
        }
      } catch (caught) {
        if (isRefused(caught)) {
          setError('That work item is not available for duplicate links.');
        } else {
          setError(formatMutationError(caught));
        }
        return;
      } finally {
        setChecking(false);
      }
    }
    try {
      const updated = await mutation.mutateAsync({
        itemId: detail.id,
        body: buildLinkReplacement(detail, { duplicateOfId: next }),
      });
      api.putDetail(updated);
      await invalidateWorkScope(api.queryClient, api.scope);
      setChosen(null);
      setConflict(false);
      setNotice(next ? 'Duplicate link saved.' : 'Duplicate link cleared.');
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
    setNotice('Latest values loaded. Review your duplicate choice and try again.');
  };

  const currentRef = getRef(detail.duplicateOfId);
  const draftRefValue = draft ? getRef(draft) : undefined;
  const draftLabel = chosen
    ? `${chosen.key} · ${chosen.title}`
    : draftRefValue?.available
      ? `${draftRefValue.key ?? ''} · ${draftRefValue.title ?? ''}`
      : draft
        ? 'Selected work item'
        : '';
  const searchDenied = search.isError && isRefused(search.error);
  const searchError = search.isError && !searchDenied ? search.error : null;

  return (
    <div className="mt-4">
      <h4 className="text-xs font-semibold text-fg-2">Duplicate</h4>
      {detail.duplicateOfId ? (
        <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-2 text-xs">
          <span className="text-fg-3">Duplicate of</span>
          {currentRef?.available ? (
            <button
              type="button"
              onClick={() => onOpen(detail.duplicateOfId!)}
              className="min-h-7 min-w-0 truncate text-left font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11 cursor-pointer"
            >
              {`${currentRef.key ?? ''} ${currentRef.title ?? ''}`.trim()}
            </button>
          ) : (
            <span className="min-w-0 truncate text-fg-3">
              {currentRef?.loading ? 'Loading…' : 'Restricted or unavailable item'}
            </span>
          )}
          {canManage && (
            <button
              type="button"
              aria-label={`Clear duplicate ${currentRef?.available ? currentRef.key ?? 'item' : 'item'}`}
              disabled={mutation.isPending}
              onClick={clearDraft}
              className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 max-md:min-h-11 cursor-pointer"
            >
              Clear duplicate
            </button>
          )}
        </div>
      ) : (
        <p className="mt-1 text-xs text-fg-3">No duplicate linked.</p>
      )}

      {!canManage ? (
        <p className="mt-2 text-xs text-fg-3">
          {readOnlyReason ?? 'You cannot change duplicate links for this work.'}
        </p>
      ) : (
        <div className="mt-2 space-y-2">
          <label className="block text-xs font-medium text-muted-foreground">
            <span>Find duplicate of</span>
            <input
              type="search"
              aria-label="Search duplicate work"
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
              Duplicate search is unavailable.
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
                Retry duplicate search
              </Button>
            </div>
          ) : search.isPending ? (
            <p role="status" className="text-xs text-fg-3">
              Searching work…
            </p>
          ) : candidates.length === 0 ? (
            <p className="text-xs text-fg-3">No matching work.</p>
          ) : (
            <ul aria-label="Duplicate candidates" className="space-y-1">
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
                    aria-label={`Choose ${item.key} ${item.title} as duplicate`}
                    disabled={mutation.isPending || checking}
                    onClick={() => choose(item)}
                    className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 max-md:min-h-11 cursor-pointer"
                  >
                    Choose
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
                {search.isFetchingNextPage ? 'Loading more work…' : 'Load more duplicate results'}
              </Button>
              {search.isFetchNextPageError && !isRefused(search.error) && (
                <button
                  type="button"
                  onClick={() => void search.fetchNextPage()}
                  className="text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11 cursor-pointer"
                >
                  Retry loading more duplicates
                </button>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 break-words text-xs text-fg-2">
              {draft ? `Selected duplicate: ${draftLabel}` : dirty ? 'Duplicate link will be cleared.' : ''}
            </span>
            {draft && (
              <button
                type="button"
                onClick={clearDraft}
                disabled={mutation.isPending || checking}
                className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 max-md:min-h-11 cursor-pointer"
              >
                Clear selection
              </button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!dirty || mutation.isPending || checking}
              onClick={() => void submit()}
              className="max-md:h-11"
            >
              {checking ? 'Checking duplicate…' : mutation.isPending ? 'Saving…' : 'Save duplicate'}
            </Button>
          </div>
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
