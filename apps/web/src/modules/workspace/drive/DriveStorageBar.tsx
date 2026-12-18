import React from 'react';
import { useWorkspaceStorage } from '../../../api/queries/useWorkspaceTrash';
import { formatBytes } from '../../../lib/formatBytes';

/** The limit the server answers when no org quota is configured (2^53 - 1): no bar, just usage. */
const NO_LIMIT_BYTES = 9_007_199_254_740_991;

/**
 * The org storage bar in the Drive navigation: how much of the limit is used, split between
 * Active and Trash. Guests never get a bar (and the hook never calls for them); with no limit
 * configured only the used line shows. A failed read shows nothing rather than wrong figures.
 */
export const DriveStorageBar: React.FC<{ enabled?: boolean }> = ({ enabled = true }) => {
  const storage = useWorkspaceStorage({ enabled });
  const data = storage.data;
  // A persona switch to a guest keeps the session's `me`, so the hook's own session check
  // cannot see it: the caller gates on the persona it rendered for. Cached figures from the
  // previous persona must not show either.
  if (!enabled || !data) return null;

  const used = formatBytes(data.usedBytes);
  if (data.limitBytes === NO_LIMIT_BYTES) {
    return (
      <div className="px-4 py-3 border-t border-border">
        <p className="text-xs text-muted-foreground tabular-nums">{used} used</p>
      </div>
    );
  }

  const limit = Math.max(data.limitBytes, 1);
  const percent = Math.min(100, Math.round((data.usedBytes / limit) * 100));
  const activeWidth = Math.min(100, (data.activeBytes / limit) * 100);
  const trashWidth = Math.min(100 - activeWidth, (data.trashBytes / limit) * 100);

  return (
    <div className="px-4 py-3 border-t border-border">
      <div
        role="meter"
        aria-label="Organization storage"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={`${used} of ${formatBytes(data.limitBytes)} used`}
        className="flex h-2 w-full overflow-hidden rounded-full bg-muted"
      >
        <div className="h-full bg-primary" style={{ width: `${activeWidth}%` }} />
        <div className="h-full bg-amber-500" style={{ width: `${trashWidth}%` }} />
      </div>
      <p className="mt-1.5 text-xs text-muted-foreground tabular-nums">
        {used} of {formatBytes(data.limitBytes)} used
      </p>
      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground tabular-nums">
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full bg-primary shrink-0" aria-hidden="true" />
          Active {formatBytes(data.activeBytes)}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full bg-amber-500 shrink-0" aria-hidden="true" />
          Trash {formatBytes(data.trashBytes)}
        </span>
      </div>
    </div>
  );
};
