// Loads the document screen with its editor only when it is shown. Nothing here may import yjs or
// Tiptap: the Drive loads this file.
import React, { Component, Suspense, type ReactNode } from 'react';
import { Button } from '../../../components/ui/button';
import { LazyLoadBoundary } from '../../../components/lazy/LazyLoadBoundary';
import { lazyWithRetry } from '../../../lib/lazyLoad';
import type { DocScreenProps } from './DocScreen';

const Screen = lazyWithRetry(() => import('./DocScreen'));

/** Isolates runtime render errors in an editor screen so they never take down the shell or a live call. */
export class EditorCrashBoundary extends Component<{ useOld?: () => void; children: ReactNode }, { crashed: boolean }> {
  state = { crashed: false };

  static getDerivedStateFromError() {
    return { crashed: true };
  }

  render() {
    if (!this.state.crashed) return this.props.children;
    const { useOld } = this.props;
    return (
      <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <p className="text-sm text-muted-foreground">Something went wrong while showing this file.</p>
        {useOld && (
          <Button type="button" variant="ghost" size="sm" onClick={useOld}>
            Use the old screen
          </Button>
        )}
      </div>
    );
  }
}

/** `useOld`: left out, there is no older screen to go back to from here. */
export const EditorLoadFailed: React.FC<{ onRetry: () => void; useOld?: () => void }> = ({ onRetry, useOld }) => (
  <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
    <p className="text-sm text-muted-foreground">The editor could not be loaded</p>
    <div className="flex flex-wrap items-center justify-center gap-2">
      <Button type="button" variant="outline" size="sm" onClick={onRetry}>
        Try again
      </Button>
      {useOld && (
        <Button type="button" variant="ghost" size="sm" onClick={useOld}>
          Use the old screen
        </Button>
      )}
    </div>
  </div>
);

export const LiveDocScreen: React.FC<DocScreenProps> = (props) => (
  <EditorCrashBoundary>
    <LazyLoadBoundary label="the editor">
      <Suspense
        fallback={
          <p role="status" className="flex-1 p-8 text-center text-sm text-muted-foreground">
            Loading document…
          </p>
        }
      >
        <Screen {...props} />
      </Suspense>
    </LazyLoadBoundary>
  </EditorCrashBoundary>
);
