// Loads the document screen with its editor only when it is shown. Nothing here may import yjs or
// Tiptap: the Drive loads this file.
import React, { Component, lazy, Suspense, useState } from 'react';
import { Button } from '../../../components/ui/button';
import type { DocScreenProps } from './DocScreen';

const load = () => lazy(() => import('./DocScreen'));
let Screen = load();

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

class LoadBoundary extends Component<{ onRetry: () => void; children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? <EditorLoadFailed onRetry={this.props.onRetry} /> : this.props.children;
  }
}

export const LiveDocScreen: React.FC<DocScreenProps> = (props) => {
  const [attempt, setAttempt] = useState(0);
  const retry = () => {
    // A lazy component keeps its failed import for good.
    Screen = load();
    setAttempt((n) => n + 1);
  };
  return (
    <LoadBoundary key={attempt} onRetry={retry}>
      <Suspense
        fallback={
          <p role="status" className="flex-1 p-8 text-center text-sm text-muted-foreground">
            Loading document…
          </p>
        }
      >
        <Screen {...props} />
      </Suspense>
    </LoadBoundary>
  );
};
