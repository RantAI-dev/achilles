import React from 'react';
import type { FileVersion } from '../../../api/clients/fileVersionTypes';
import { cn } from '../../../lib/cn';
import { Button } from '../../ui/button';
import { VERSION_TEXT } from '../versionText';
import { FILE_VERSION_TEXT } from './fileVersionText';
import { FileVersionRow } from './FileVersionRow';
import type { FileVersionHistory } from './useFileVersionHistory';

const offline = (error: unknown) => (error as { status?: number } | null)?.status === 0;

/** The versions, newest first, under the rule that deletes the old ones. */
export const FileVersionList: React.FC<{ history: FileVersionHistory; className?: string }> = ({ history, className }) => {
  const { list, versions, shown, pinnedCount, pinLimit } = history;
  // The older neighbour of a row, whose filename it is compared with.
  const before = (index: number): FileVersion | undefined => versions[index + 1];
  const failed = offline(list.error) ? FILE_VERSION_TEXT.offline : VERSION_TEXT.listFailed;
  return (
    <div className={cn('flex min-h-0 flex-col', className)}>
      <div className="shrink-0 space-y-1 border-b border-border px-5 py-3">
        <p className="text-xs text-muted-foreground">{FILE_VERSION_TEXT.rule}</p>
        {pinnedCount !== null && (
          <p className="text-xs font-medium text-muted-foreground tabular-nums">
            {pinnedCount} of {pinLimit} kept forever
          </p>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {list.isPending ? (
          <p role="status" className="px-3 py-2 text-sm text-muted-foreground">
            Loading versions…
          </p>
        ) : !list.data ? (
          <div className="space-y-2 px-3 py-2">
            <p role="alert" className="text-sm text-foreground">
              {failed}
            </p>
            <Button variant="outline" size="sm" autoFocus onClick={() => void list.refetch()}>
              Try again
            </Button>
          </div>
        ) : (
          <>
            {list.isRefetchError && !list.isFetchNextPageError && (
              <p role="alert" className="px-3 py-2 text-xs text-destructive">
                {failed} {FILE_VERSION_TEXT.outOfDate}
              </p>
            )}
            <ul role="list" aria-label="Versions" className="space-y-0.5">
              {versions.map((version, index) => (
                <FileVersionRow
                  key={version.id}
                  version={version}
                  newName={before(index) !== undefined && before(index)!.filename !== version.filename}
                  chosen={version.id === shown?.id}
                  onChoose={history.choose}
                />
              ))}
            </ul>
          </>
        )}
        {list.hasNextPage && (
          <div className="flex flex-col items-center gap-2 py-2">
            {list.isFetchNextPageError && (
              <p role="alert" className="text-xs text-destructive">
                {failed}
              </p>
            )}
            <Button
              variant="ghost"
              size="sm"
              aria-disabled={list.isFetchingNextPage}
              onClick={() => void (list.isFetchingNextPage || history.showOlder())}
            >
              Show older versions
            </Button>
          </div>
        )}
      </div>
    </div>
  );
};
