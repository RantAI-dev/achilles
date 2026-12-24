import React from 'react';
import { ChevronLeft } from 'lucide-react';
import type { DocumentVersion } from '../../api/clients/docVersions';
import { cn } from '../../lib/cn';
import { Button } from '../ui/button';
import { RestoreQuestion } from './RestoreQuestion';
import type { VersionHistory } from './useVersionHistory';
import { VersionNameForm } from './VersionNameForm';
import { versionLabels } from './VersionRow';
import { VERSION_TEXT } from './versionText';

interface VersionPreviewPaneProps {
  history: VersionHistory;
  /** Set where the preview takes the list's place. */
  onBack?: () => void;
  renderPreview: (state: Uint8Array, version: DocumentVersion) => React.ReactNode;
  className?: string;
}

/** The chosen version, read-only, with its name and the way to restore it. */
export const VersionPreviewPane: React.FC<VersionPreviewPaneProps> = ({ history, onBack, renderPreview, className }) => {
  const { shown: version, preview, naming } = history;
  if (!version) {
    return (
      <div className={cn('flex min-h-0 min-w-0 items-center justify-center p-6', className)}>
        <p className="text-sm text-muted-foreground">Choose a version to see it.</p>
      </div>
    );
  }
  const { title, detail } = versionLabels(version);
  const formHere = naming?.from === 'preview';

  return (
    <div className={cn('flex min-h-0 min-w-0 flex-col', className)}>
      <div className="shrink-0 space-y-2 border-b border-border px-5 py-3">
        {onBack && (
          <Button variant="ghost" size="sm" className="-ml-2" onClick={onBack}>
            <ChevronLeft className="h-4 w-4" />
            Back to list
          </Button>
        )}
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h3
              tabIndex={-1}
              data-focus="previewHeading"
              className="-mx-2 rounded-sm px-2 text-sm font-semibold text-foreground tabular-nums outline-none [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              {title}
            </h3>
            <p className="text-xs text-muted-foreground tabular-nums [overflow-wrap:anywhere]">{detail}</p>
          </div>
          {!formHere && (
            <Button
              variant="outline"
              size="sm"
              data-focus="nameVersion"
              className="shrink-0"
              onClick={() => history.openNaming(version.id, 'preview')}
            >
              {version.name === null ? 'Name version' : 'Rename version'}
            </Button>
          )}
        </div>
        {formHere && (
          <VersionNameForm
            key={naming.key}
            initial={version.name ?? ''}
            pending={history.savingName}
            error={history.formError}
            onSubmit={history.submitName}
            onCancel={history.cancelNaming}
          />
        )}
      </div>

      <div
        role="region"
        aria-label="Version content"
        tabIndex={0}
        className="min-h-0 flex-1 overflow-y-auto px-5 py-4 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
      >
        {preview.data ? (
          <React.Fragment key={version.id}>{renderPreview(preview.data, version)}</React.Fragment>
        ) : preview.isError && !preview.isFetching ? (
          <div className="space-y-2">
            <p role="alert" className="text-sm text-foreground">
              {VERSION_TEXT.previewFailed}
            </p>
            <Button variant="outline" size="sm" onClick={() => void preview.refetch()}>
              Try again
            </Button>
          </div>
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            Loading version…
          </p>
        )}
      </div>

      {!version.isCurrent && (
        <div className="shrink-0 border-t border-border px-5 py-3">
          {history.asking ? (
            <RestoreQuestion
              question={history.words.question}
              pending={history.restoring}
              onCancel={history.cancelRestore}
              onConfirm={() => void history.confirmRestore()}
            />
          ) : (
            <div className="flex justify-end">
              {/* Not `disabled` while a restore runs: Cancel gives this button the focus. */}
              <Button
                size="sm"
                data-focus="restore"
                disabled={!preview.data}
                aria-disabled={history.restoring}
                className="aria-disabled:opacity-50"
                onClick={() => void (history.restoring || history.ask())}
              >
                Restore this version
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
