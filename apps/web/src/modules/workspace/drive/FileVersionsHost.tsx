import React, { useRef, useState } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import { useSessionEpoch } from '../../../api/RuntimeProvider';
import { FileVersionHistoryPanel } from '../../../components/version-history/file/FileVersionHistoryPanel';
import { useAchilles } from '../../../store/AchillesContext';
import type { DriveUploadsHandle } from '../uploads/driveUploadsHook';
import { DriveUploadsPanel } from './DriveUploadsPanel';
import { FileVersionEntryContext, type FileVersionEntry } from './fileVersionEntry';
import { renderDriveFileVersion } from './FileVersionPreview';
import { useVersionFilePick } from './useVersionFilePick';

/** The file a version screen was opened for, on one person's screen. */
interface Target {
  screenKey: string;
  assetId: string;
  title: string;
}

interface FileVersionsHostProps {
  /** The Drive's upload queue, which new versions join. */
  uploads: DriveUploadsHandle;
  children: React.ReactNode;
}

/**
 * Holds the version history and the "Upload new version" picker above the Drive's screens, so they
 * stay while the list or the open file behind them changes. The history closes with another file or
 * person; a chosen file is dropped only with another person.
 */
export const FileVersionsHost: React.FC<FileVersionsHostProps> = ({ uploads, children }) => {
  const { canAccess, route, uploadLimits } = useAccess();
  // A hybrid door would else ask the demo door about the server's files.
  const backed = canAccess('drive.versions') && route('drive.versions') === route('workspace');
  const { currentUser, activeAssetId } = useAchilles();
  const epoch = useSessionEpoch();
  const screenKey = `${currentUser.id}/${activeAssetId}`;
  const [target, setTarget] = useState<Target | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  // A row that went to Trash takes its button with it; focus then goes to the screen's first control.
  const finalFocus = useRef({
    get current(): HTMLElement | null {
      return opener.current?.isConnected ? opener.current : (root.current?.querySelector('button') ?? null);
    },
  }).current;

  const picker = useVersionFilePick({
    personKey: `${currentUser.id}/${epoch}`,
    upload: uploads.enqueueVersion,
    finalFocus,
  });
  const here = target?.screenKey === screenKey && backed;
  // While rendering, so the panel never asks about a file or a person it was not opened for.
  if (historyOpen && !here) setHistoryOpen(false);

  // The role alone is not enough: the owner of a file in a view-only Space may not edit it, and
  // `canRename` says so.
  const offered: FileVersionEntry['offered'] = (asset) =>
    backed &&
    asset.kind === 'file' &&
    !asset.trashedAt &&
    asset.access.canRename &&
    (asset.access.role === 'owner' || asset.access.role === 'editor');
  const entry: FileVersionEntry = {
    offered,
    offersUpload: (asset) => offered(asset) && uploadLimits.storageConfigured,
    uploadVersion: (asset, from) => {
      opener.current = from;
      picker.pick(asset);
    },
    uploadRows: (assetId, onOpenTrash) => (
      <DriveUploadsPanel
        uploads={uploads.uploads.filter((upload) => upload.versionOf === assetId)}
        onCancel={uploads.cancel}
        onRetry={uploads.retry}
        onDismiss={uploads.dismiss}
        onOpenTrash={onOpenTrash}
      />
    ),
    openHistory: (asset, from) => {
      opener.current = from;
      setTarget({ screenKey, assetId: asset.id, title: asset.title });
      setHistoryOpen(true);
    },
  };

  return (
    <FileVersionEntryContext.Provider value={entry}>
      <div ref={root} className="contents">
        {children}
      </div>
      {picker.elements}
      {target && (
        <FileVersionHistoryPanel
          key={`${target.screenKey}/${target.assetId}`}
          assetId={target.assetId}
          title={target.title}
          open={historyOpen && here}
          onOpenChange={setHistoryOpen}
          finalFocus={finalFocus}
          renderPreview={renderDriveFileVersion(target.assetId)}
        />
      )}
    </FileVersionEntryContext.Provider>
  );
};
