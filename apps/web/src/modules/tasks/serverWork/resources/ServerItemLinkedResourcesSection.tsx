import React from 'react';
import { formatMutationError } from '../../../../api/errors';
import { Button } from '../../../../components/ui/button';
import { LockedResourceRow } from '../../attachments/ItemFileRow';
import { ServerResourceRow } from './ServerResourceRow';
import {
  canDetachServerLink,
  type ServerItemResourcesState,
} from './useServerItemResources';

export interface ServerItemLinkedResourcesSectionProps {
  state: ServerItemResourcesState;
  extras?: React.ReactNode;
}

/**
 * Linked resources section for a server work item: keeps only non-file links (docs, meetings,
 * mail, chat, base records, calendar events, origin, and restricted links without a file source).
 */
export const ServerItemLinkedResourcesSection: React.FC<ServerItemLinkedResourcesSectionProps> = ({
  state,
  extras,
}) => {
  const {
    app,
    access,
    item,
    isGuest,
    linksQuery,
    refused,
    resourceRows,
    pendingId,
    resourceError,
    resourceNotice,
    unlink,
    linkedSectionRef,
    resourceListRef,
  } = state;

  return (
    <section
      ref={linkedSectionRef}
      tabIndex={-1}
      aria-label="Linked resources"
      className="mt-7 space-y-2 outline-none"
    >
      <div className="mb-2 flex h-6 items-center justify-between">
        <h3 className="text-[13px] font-semibold text-foreground">Linked resources</h3>
      </div>

      {linksQuery.isPending ? (
        <p role="status" className="text-[13px] text-fg-3">
          Loading linked resources…
        </p>
      ) : linksQuery.isError ? (
        refused ? (
          <p role="status" className="text-[13px] text-fg-3">
            Linked resources are not available.
          </p>
        ) : (
          <div className="space-y-2">
            <p
              role="alert"
              className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
            >
              {formatMutationError(linksQuery.error)}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void linksQuery.refetch()}
              className="max-md:h-11"
            >
              Retry
            </Button>
          </div>
        )
      ) : resourceRows.length === 0 ? (
        <p className="text-[13px] text-fg-3">No linked resources.</p>
      ) : (
        <ul ref={resourceListRef} className="flex flex-col gap-1.5">
          {resourceRows.map((row, index) => {
            if (row.restricted || !row.source) {
              return (
                <LockedResourceRow
                  key={`restricted-${index}`}
                  title="Restricted source"
                  description="You don't have access to this origin source."
                />
              );
            }
            const detachable = canDetachServerLink(row, item, isGuest);
            return (
              <ServerResourceRow
                key={row.id ?? row.linkId ?? `${row.relation}-${index}`}
                row={row}
                source={row.source}
                app={app}
                access={access}
                detachable={detachable}
                unlinking={pendingId === row.linkId}
                onUnlink={() => void unlink(row, index)}
              />
            );
          })}
        </ul>
      )}

      {resourceError && (
        <p
          role="alert"
          className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
        >
          {resourceError}
        </p>
      )}
      {resourceNotice && (
        <p role="status" className="text-xs text-fg-2">
          {resourceNotice}
        </p>
      )}

      {extras}
    </section>
  );
};
