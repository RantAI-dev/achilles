import React, { useRef, useState } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import { FileVersionHistoryPanel } from '../../../components/version-history/file/FileVersionHistoryPanel';
import { useAchilles } from '../../../store/AchillesContext';
import { FileVersionEntryContext, type FileVersionEntry } from './fileVersionEntry';
import { renderDriveFileVersion } from './FileVersionPreview';

/** The file a version screen was opened for, on one person's screen. */
interface Target {
  screenKey: string;
  assetId: string;
  title: string;
}

/**
 * Holds the version history above the Drive's screens, so it stays where it is while the list or the
 * open file behind it changes. It closes with another file or person.
 */
export const FileVersionsHost: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { canAccess, route } = useAccess();
  // A hybrid door would else ask the demo door about the server's files.
  const backed = canAccess('drive.versions') && route('drive.versions') === route('workspace');
  const { currentUser, activeAssetId } = useAchilles();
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

  const here = target?.screenKey === screenKey && backed;
  // While rendering, so the panel never asks about a file or a person it was not opened for.
  if (historyOpen && !here) setHistoryOpen(false);

  const entry: FileVersionEntry = {
    offered: (asset) =>
      backed &&
      asset.kind === 'file' &&
      !asset.trashedAt &&
      (asset.access.role === 'owner' || asset.access.role === 'editor'),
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
