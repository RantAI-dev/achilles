import React from 'react';
import type { DocumentVersion, RestoredDocumentVersion } from '../../api/clients/docVersions';
import type { RestoreOutcome } from '../../lib/docSync/types';
import { useIsPhone } from '../../lib/phone';
import { usePhoneBack } from '../../lib/usePhoneBack';
import { Button } from '../ui/button';
import { usePanelFocus } from './usePanelFocus';
import { useVersionHistory } from './useVersionHistory';
import { VersionList } from './VersionList';
import { VersionMessages } from './VersionMessages';
import { VersionPreviewPane } from './VersionPreviewPane';
import type { VersionNoun } from './versionText';

interface VersionHistoryBodyProps {
  assetId: string;
  noun?: VersionNoun;
  open: boolean;
  /** Preview and list side by side; otherwise one of them at a time. */
  wide: boolean;
  onClose: () => void;
  renderPreview: (state: Uint8Array, version: DocumentVersion) => React.ReactNode;
  onRestored?: (restored: RestoredDocumentVersion) => void;
  onRestoreStarted?: () => void;
  onRestoreSettled?: (outcome: RestoreOutcome) => void;
  onAccessRefused?: () => void;
}

/** What is inside the open panel. It mounts with each opening, so each one starts afresh. */
export const VersionHistoryBody: React.FC<VersionHistoryBodyProps> = ({
  assetId,
  noun,
  open,
  wide,
  onClose,
  renderPreview,
  onRestored,
  onRestoreStarted,
  onRestoreSettled,
  onAccessRefused,
}) => {
  const [root, focus] = usePanelFocus();
  const history = useVersionHistory({
    assetId,
    noun,
    wide,
    focus,
    onRestored,
    onRestoreStarted,
    onRestoreSettled,
    onAccessRefused,
  });
  const isPhone = useIsPhone();
  const previewing = history.shown !== null;
  // The sheet itself owns the entry below this one, so Back leaves the preview before it closes.
  usePhoneBack(isPhone && open && !wide && previewing && !history.stopped, history.back);

  return (
    <div ref={root} className="flex min-h-0 flex-1 flex-col">
      {history.stopped ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <p role="alert" className="text-sm font-medium text-foreground">
            {history.stopped}
          </p>
          <Button variant="outline" size="sm" autoFocus onClick={onClose}>
            Close
          </Button>
        </div>
      ) : (
        <>
          <VersionMessages history={history} />
          {wide ? (
            <div className="flex min-h-0 flex-1">
              <VersionPreviewPane history={history} renderPreview={renderPreview} className="flex-1 border-r border-border" />
              <VersionList history={history} className="w-80 shrink-0" />
            </div>
          ) : previewing ? (
            <VersionPreviewPane history={history} onBack={history.back} renderPreview={renderPreview} className="flex-1" />
          ) : (
            <VersionList history={history} className="flex-1" />
          )}
        </>
      )}
    </div>
  );
};
