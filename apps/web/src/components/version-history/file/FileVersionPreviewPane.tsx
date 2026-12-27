import React, { useId, useState, useSyncExternalStore } from 'react';
import { onlineManager } from '@tanstack/react-query';
import { ChevronLeft, Download } from 'lucide-react';
import type { FileVersion } from '../../../api/clients/fileVersionTypes';
import { cn } from '../../../lib/cn';
import { Button } from '../../ui/button';
import { RestoreQuestion } from '../RestoreQuestion';
import { versionDetail, versionTitle } from './fileVersionFacts';
import { FILE_VERSION_TEXT } from './fileVersionText';
import type { FileVersionHistory, MintVersionDownload } from './useFileVersionHistory';

/** What a preview needs to draw one version with the file viewers. */
export interface VersionPreviewSource {
  mint: MintVersionDownload;
  download: () => void;
}

export type RenderVersionPreview = (version: FileVersion, source: VersionPreviewSource) => React.ReactNode;

interface FileVersionPreviewPaneProps {
  history: FileVersionHistory;
  /** Set where the preview takes the list's place. */
  onBack?: () => void;
  renderPreview: RenderVersionPreview;
  className?: string;
}

const subscribeOnline = (changed: () => void) => onlineManager.subscribe(changed);
const isOnline = () => onlineManager.isOnline();

/**
 * The viewers hold their read back while there is no connection, and would only spin. One chosen
 * offline says so and draws when the connection is back; one already drawn stays.
 */
const WhenReachable: React.FC<{ children: () => React.ReactNode }> = ({ children }) => {
  const online = useSyncExternalStore(subscribeOnline, isOnline);
  const [reached, setReached] = useState(online);
  if (online && !reached) setReached(true);
  if (!reached) {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {FILE_VERSION_TEXT.offlinePreview}
      </p>
    );
  }
  return <>{children()}</>;
};

/** The chosen version, read-only, with the ways to download, restore and keep it. */
export const FileVersionPreviewPane: React.FC<FileVersionPreviewPaneProps> = ({
  history,
  onBack,
  renderPreview,
  className,
}) => {
  const { shown: version, gone, question, busy, pinnedCount, pinLimit } = history;
  const fullId = useId();
  if (!version) {
    return (
      <div className={cn('flex min-h-0 min-w-0 items-center justify-center p-6', className)}>
        <p className="text-sm text-muted-foreground">{FILE_VERSION_TEXT.choose}</p>
      </div>
    );
  }
  const full = !version.isPinned && pinnedCount !== null && pinnedCount >= pinLimit;

  return (
    <div className={cn('flex min-h-0 min-w-0 flex-col', className)}>
      <div className="shrink-0 space-y-2 border-b border-border px-5 py-3">
        {onBack && (
          <Button variant="ghost" size="sm" className="-ml-2" onClick={onBack}>
            <ChevronLeft className="h-4 w-4" />
            Back to list
          </Button>
        )}
        <div>
          <h3
            tabIndex={-1}
            data-focus="previewHeading"
            className="-mx-2 rounded-sm px-2 text-sm font-semibold text-foreground tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            {versionTitle(version)}
          </h3>
          <p className="text-xs text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
            {version.filename} · {versionDetail(version)}
          </p>
        </div>
      </div>

      <div
        role="region"
        aria-label="Version content"
        tabIndex={0}
        className="min-h-0 flex-1 overflow-y-auto px-5 py-4 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
      >
        <WhenReachable key={version.id}>
          {() =>
            renderPreview(version, {
              mint: history.mintFor(version.id),
              download: () => void history.download(version),
            })
          }
        </WhenReachable>
      </div>

      <div className="shrink-0 space-y-2 border-t border-border px-5 py-3">
        {question ? (
          <RestoreQuestion
            pending={busy}
            question={question.kind === 'restore' ? FILE_VERSION_TEXT.question : FILE_VERSION_TEXT.unpinQuestion}
            confirmLabel={question.kind === 'restore' ? 'Restore this version' : 'Stop keeping'}
            onCancel={history.cancel}
            onConfirm={history.confirm}
          />
        ) : (
          <>
            {full && (
              <p id={fullId} className="text-xs text-muted-foreground">
                {FILE_VERSION_TEXT.full(pinLimit)}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button variant="ghost" size="sm" className="mr-auto" onClick={() => void history.download(version)}>
                <Download className="h-4 w-4" />
                Download
              </Button>
              {/* Never `disabled`: a disabled button drops the focus it holds. */}
              <Button
                variant="outline"
                size="sm"
                data-focus="pin"
                aria-disabled={full || busy || gone}
                aria-describedby={full ? fullId : undefined}
                className="aria-disabled:opacity-50"
                onClick={history.togglePin}
              >
                {version.isPinned ? 'Stop keeping' : 'Keep forever'}
              </Button>
              {!version.isCurrent && (
                <Button
                  size="sm"
                  data-focus="restore"
                  aria-disabled={busy || gone}
                  className="aria-disabled:opacity-50"
                  onClick={() => void (busy || history.askRestore())}
                >
                  Restore this version
                </Button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
};
