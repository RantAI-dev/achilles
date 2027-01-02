// The screen of a shared file, loaded with its editor only when it is shown. Nothing here may import
// yjs or an editor: the Drive loads this file.
import React, { Suspense, type ComponentType } from 'react';
import { LazyLoadBoundary } from '../../../components/lazy/LazyLoadBoundary';
import { lazyWithRetry } from '../../../lib/lazyLoad';
import { EditorCrashBoundary } from '../docs/LiveDocScreen';

export interface FileScreenProps {
  assetId: string;
  title: string;
}

export type LoadScreen = () => Promise<{ default: ComponentType<FileScreenProps> }>;

// One retryable lazy component for each way of loading it, so a screen that loaded stays loaded.
const screens = new Map<LoadScreen, ComponentType<FileScreenProps>>();
function screenOf(load: LoadScreen): ComponentType<FileScreenProps> {
  let screen = screens.get(load);
  if (!screen) screens.set(load, (screen = lazyWithRetry(load)));
  return screen;
}

/** `loading` is what is said while it loads. `useOld` is offered when it cannot be loaded at all. */
export const LazyScreen: React.FC<FileScreenProps & { load: LoadScreen; loading: string; useOld?: () => void }> = ({ load, loading, useOld, ...props }) => {
  const Screen = screenOf(load);
  return (
    <EditorCrashBoundary useOld={useOld}>
      <LazyLoadBoundary
        label="the editor"
        extraAction={useOld ? { label: 'Use the old screen', onClick: useOld } : undefined}
      >
        <Suspense
          fallback={
            <p role="status" className="flex-1 p-8 text-center text-sm text-muted-foreground">
              {loading}
            </p>
          }
        >
          <Screen {...props} />
        </Suspense>
      </LazyLoadBoundary>
    </EditorCrashBoundary>
  );
};
