import { createContext, useContext } from 'react';
import type { AssetResponse } from '../../../api/clients/workspace';

/** The version actions of a Drive file, for the menus of the open file, the rows and the cards. */
export interface FileVersionEntry {
  /** Whether this person gets them for this file: an editor or owner of a file that is not in Trash. */
  offered: (asset: AssetResponse) => boolean;
  /** `from` is the control used, which gets focus back. */
  openHistory: (asset: AssetResponse, from: HTMLElement) => void;
}

export const FileVersionEntryContext = createContext<FileVersionEntry | null>(null);

/** Null where nothing hosts the version screens, and there the menus offer none. */
export const useFileVersionEntry = () => useContext(FileVersionEntryContext);
