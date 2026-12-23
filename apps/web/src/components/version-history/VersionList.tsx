import React from 'react';
import { cn } from '../../lib/cn';
import { Button } from '../ui/button';
import type { VersionHistory } from './useVersionHistory';
import { VersionNameForm } from './VersionNameForm';
import { VersionRow } from './VersionRow';
import { VERSION_TEXT } from './versionText';

/** The history, newest first, under the way to name the live document. */
export const VersionList: React.FC<{ history: VersionHistory; className?: string }> = ({ history, className }) => {
  const { list, versions, shown, naming } = history;
  return (
    <div className={cn('flex min-h-0 flex-col', className)}>
      <div className="shrink-0 space-y-2 border-b border-border px-5 py-3">
        <p className="text-xs text-muted-foreground">{VERSION_TEXT.intro}</p>
        {naming?.from === 'list' ? (
          <VersionNameForm
            key={naming.key}
            initial=""
            pending={history.savingName}
            error={history.formError}
            onSubmit={history.submitName}
            onCancel={history.cancelNaming}
          />
        ) : (
          <Button variant="outline" size="sm" data-focus="nameLive" onClick={() => history.openNaming(null, 'list')}>
            Name current version
          </Button>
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
              {VERSION_TEXT.listFailed}
            </p>
            <Button variant="outline" size="sm" onClick={() => void list.refetch()}>
              Try again
            </Button>
          </div>
        ) : versions.length === 0 ? (
          <p className="px-3 py-2 text-sm text-muted-foreground">{VERSION_TEXT.empty}</p>
        ) : (
          <ul role="list" aria-label="Versions" className="space-y-0.5">
            {versions.map((version) => (
              <VersionRow key={version.id} version={version} chosen={version.id === shown?.id} onChoose={history.choose} />
            ))}
          </ul>
        )}
        {list.hasNextPage && (
          <div className="flex flex-col items-center gap-2 py-2">
            {list.isFetchNextPageError && (
              <p role="alert" className="text-xs text-destructive">
                {VERSION_TEXT.listFailed}
              </p>
            )}
            <Button
              variant="ghost"
              size="sm"
              disabled={list.isFetchingNextPage}
              onClick={() => void history.showOlder()}
            >
              Show older versions
            </Button>
          </div>
        )}
      </div>
    </div>
  );
};
