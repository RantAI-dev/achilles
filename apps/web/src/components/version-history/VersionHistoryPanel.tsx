import React from 'react';
import type { DocumentVersion, RestoredDocumentVersion } from '../../api/clients/docVersions';
import type { RestoreOutcome } from '../../lib/docSync/types';
import { VersionHistoryBody } from './VersionHistoryBody';
import { VersionHistoryFrame } from './VersionHistoryFrame';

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
  return (
    <VersionHistoryFrame subject={title} open={open} onOpenChange={onOpenChange} finalFocus={finalFocus}>
      {(wide) => (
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
      )}
    </VersionHistoryFrame>
  );
};
