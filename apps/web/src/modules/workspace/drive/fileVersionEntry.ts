import { createContext, useContext, type ReactNode } from 'react';
import type { AssetResponse } from '../../../api/clients/workspace';

/** The version actions of a Drive file, for the menus of the open file, the rows and the cards. */
export interface FileVersionEntry {
  /** Whether this person gets them for this file: an editor or owner of a file that is not in Trash. */
  offered: (asset: AssetResponse) => boolean;
  /** `from` is the control used, which gets focus back. */
  openHistory: (asset: AssetResponse, from: HTMLElement) => void;
  /** As `offered`, and the server has somewhere to put the bytes. */
  offersUpload: (asset: AssetResponse) => boolean;
  /** Asks for one file and uploads it as the file's next version. */
  uploadVersion: (asset: AssetResponse, from: HTMLElement) => void;
  /** The upload rows of this file's new versions, for a screen with no uploads panel of its own. */
  uploadRows: (assetId: string, onOpenTrash?: () => void) => ReactNode;
}

export const FileVersionEntryContext = createContext<FileVersionEntry | null>(null);

/** Null where nothing hosts the version screens, and there the menus offer none. */
export const useFileVersionEntry = () => useContext(FileVersionEntryContext);
