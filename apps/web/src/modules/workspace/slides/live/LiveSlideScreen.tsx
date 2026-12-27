// Loads the slide screen with its editor only when it is shown. Nothing here may import yjs or the
// slide editor: the Drive loads this file.
import React from 'react';
import { setSlideEditorOn } from '../../docs/liveEditor';
import { LazyScreen, type FileScreenProps, type LoadScreen } from '../../live/LazyScreen';

export type SlideScreenProps = FileScreenProps;

const loadScreen: LoadScreen = () => import('./SlideScreen');
const useOld = () => setSlideEditorOn(false);

/** `load` is for tests; the default loads the screen. */
export const LiveSlideScreen: React.FC<SlideScreenProps & { load?: LoadScreen }> = ({ load = loadScreen, ...props }) => (
  <LazyScreen {...props} load={load} loading="Loading slides…" useOld={useOld} />
);
