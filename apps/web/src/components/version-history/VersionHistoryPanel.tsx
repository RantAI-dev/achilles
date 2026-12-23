import React from 'react';
import type { DocumentVersion, RestoredDocumentVersion } from '../../api/clients/docVersions';
import { cn } from '../../lib/cn';
import type { RestoreOutcome } from '../../lib/docSync/types';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { SheetDialog, SheetDialogContent } from '../ui/sheet-dialog';
import { VersionHistoryBody } from './VersionHistoryBody';

const WIDE_QUERY = '(min-width: 1024px)';

export interface VersionHistoryPanelProps {
  assetId: string;
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Draws one version read-only. The mounting editor passes its own; Docs has `DocVersionPreview`. */
  renderPreview: (state: Uint8Array, version: DocumentVersion) => React.ReactNode;
  /** After this person's restore. The editor loads the new state. */
  onRestored?: (restored: RestoredDocumentVersion) => void;
  /** A restore request left. It is told how it ended even when this panel is closed by then. */
  onRestoreStarted?: () => void;
  onRestoreSettled?: (outcome: RestoreOutcome) => void;
  /** The server said this person is no editor. The panel says so and waits to be closed. */
  onAccessRefused?: () => void;
  /** Where focus goes on close, when the control that opened the panel is not what had focus. */
  finalFocus?: React.RefObject<HTMLElement | null>;
}

/**
 * The version history of one document: a dialog, or a sheet on a phone. It knows nothing about the
 * kind of document; the editor that mounts it draws the versions.
 */
export const VersionHistoryPanel: React.FC<VersionHistoryPanelProps> = ({
  assetId,
  title,
  open,
  onOpenChange,
  renderPreview,
  onRestored,
  onRestoreStarted,
  onRestoreSettled,
  onAccessRefused,
  finalFocus,
}) => {
  const wide = useMediaQuery(WIDE_QUERY);
  return (
    <SheetDialog open={open} onOpenChange={onOpenChange}>
      <SheetDialogContent
        title="Version history"
        description={title}
        closeLabel="Done"
        finalFocus={finalFocus && (() => (finalFocus.current?.isConnected ? finalFocus.current : true))}
        className={cn(
          'flex h-[min(46rem,calc(100dvh-3rem))] flex-col overflow-hidden',
          wide ? 'max-w-5xl' : 'max-w-2xl',
        )}
      >
        <VersionHistoryBody
          key={assetId}
          assetId={assetId}
          open={open}
          wide={wide}
          onClose={() => onOpenChange(false)}
          renderPreview={renderPreview}
          onRestored={onRestored}
          onRestoreStarted={onRestoreStarted}
          onRestoreSettled={onRestoreSettled}
          onAccessRefused={onAccessRefused}
        />
      </SheetDialogContent>
    </SheetDialog>
  );
};
