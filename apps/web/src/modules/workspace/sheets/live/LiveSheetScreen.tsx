// Loads the sheet screen with its editor only when it is shown. Nothing here may import yjs or the
// sheet editor: the Drive loads this file.
import React from 'react';
import { LazyScreen, type FileScreenProps, type LoadScreen } from '../../live/LazyScreen';

export type SheetScreenProps = FileScreenProps;

const loadScreen: LoadScreen = () => import('./SheetScreen');

/** `load` is for tests; the default loads the screen. */
export const LiveSheetScreen: React.FC<SheetScreenProps & { load?: LoadScreen }> = ({ load = loadScreen, ...props }) => (
  <LazyScreen {...props} load={load} loading="Loading sheet…" />
);
