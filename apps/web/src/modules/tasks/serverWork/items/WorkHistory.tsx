import React, { useMemo } from 'react';
import { PersonAvatar } from '../../../../components/profile/PersonAvatar';
import { Button } from '../../../../components/ui/button';
import { formatMutationError } from '../../../../api/errors';
import type { WorkItemDetail } from '../../../../api/clients/work/items';
import { Section } from '../../taskDetailParts';
import { isWorkRefused } from './api';
import { useWorkHistory } from './queries';
import { personById, type PersonOption } from './people';
import { formatDateTime, historyEventLabel } from './labels';

export interface WorkHistoryProps {
  detail: WorkItemDetail;
  people: readonly PersonOption[];
}

export const WorkHistory: React.FC<WorkHistoryProps> = ({ detail, people }) => {
  const historyQuery = useWorkHistory(detail.id, true);
  const entries = useMemo(
    () => historyQuery.data?.pages.flatMap((page) => page.data) ?? [],
    [historyQuery.data],
  );
  const initialError = historyQuery.isError && entries.length === 0 ? historyQuery.error : null;
  const fetchError = historyQuery.isFetchNextPageError ? historyQuery.error : null;

  return (
    <Section
      title="History"
      aside={entries.length ? `${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}` : undefined}
    >
      {initialError ? (
        <div className="space-y-2">
          <p role="alert" className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]">
            {isWorkRefused(initialError) ? 'History is not available.' : formatMutationError(initialError)}
          </p>
          {!isWorkRefused(initialError) && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void historyQuery.refetch()}
              className="max-md:h-11"
            >
              Retry history
            </Button>
          )}
        </div>
      ) : historyQuery.isPending && entries.length === 0 ? (
        <p role="status" className="text-xs text-fg-3">
          Loading history…
        </p>
      ) : entries.length === 0 ? (
        <p className="text-xs text-fg-3">No history yet.</p>
      ) : (
        <ol className="space-y-2.5">
          {entries.map((entry) => {
            const actor = personById(people, entry.actorId);
            return (
              <li key={entry.id} className="flex items-start gap-2 text-[13px] text-fg-2">
                {actor ? (
                  <PersonAvatar userId={actor.id} name={actor.name} size="xs" className="mt-0.5" />
                ) : (
                  <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-muted text-[10px] text-fg-3">
                    ?
                  </span>
                )}
                <span className="min-w-0 flex-1 break-words">
                  <span className="font-medium text-foreground">{actor?.name ?? 'Unknown user'}</span>{' '}
                  {historyEventLabel(entry.event)}
                  {entry.reason ? <span className="text-fg-3"> · {entry.reason}</span> : null}
                </span>
                <span className="shrink-0 text-xs tabular-nums text-fg-3">
                  {formatDateTime(entry.createdAt)}
                </span>
              </li>
            );
          })}
        </ol>
      )}
      {fetchError && (
        <p role="alert" className="cal-tone-red mt-2 rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]">
          {formatMutationError(fetchError)}
        </p>
      )}
      {historyQuery.hasNextPage && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={historyQuery.isFetchingNextPage}
          onClick={() => void historyQuery.fetchNextPage()}
          className="mt-2 max-md:h-11"
        >
          {historyQuery.isFetchingNextPage
            ? 'Loading history…'
            : historyQuery.isFetchNextPageError
              ? 'Retry loading history'
              : 'Load more history'}
        </Button>
      )}
    </Section>
  );
};
