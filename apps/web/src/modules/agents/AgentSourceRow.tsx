import React from 'react';
import { isRefused } from '../../api/errors';
import { useWorkspaceAsset } from '../../api/queries/useWorkspaceAssets';

/**
 * One retrieved source in the audit drawer, labelled from the server by id. Until the
 * server answers (or when it refuses), no title from sample data is shown and there is
 * no open button; a disabled read (no workspace door) reads as restricted, not loading.
 */
export const AgentSourceRow: React.FC<{ assetId: string; onOpen: (id: string) => void }> = ({
  assetId,
  onOpen,
}) => {
  const query = useWorkspaceAsset(assetId);
  const answered = query.data && !isRefused(query.error) ? query.data : null;
  const failed = Boolean(query.error && !isRefused(query.error));
  const loading = query.isPending && query.fetchStatus !== 'idle';
  return (
    <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-background px-3 py-2 text-xs">
      <span className="truncate font-medium text-foreground">
        {answered
          ? answered.title
          : failed
            ? 'Couldn’t load this file.'
            : loading
              ? 'Loading source…'
              : 'Restricted source'}
      </span>
      {answered && (
        <button
          type="button"
          onClick={() => onOpen(assetId)}
          className="text-xs font-medium text-primary hover:underline shrink-0 cursor-pointer"
        >
          Open
        </button>
      )}
    </div>
  );
};
