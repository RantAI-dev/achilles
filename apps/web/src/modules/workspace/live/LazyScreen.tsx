// The screen of a shared file, loaded with its editor only when it is shown. Nothing here may import
// yjs or an editor: the Drive loads this file.
import React, { Component, lazy, Suspense, useState, type ComponentType } from 'react';
import { EditorLoadFailed } from '../docs/LiveDocScreen';

export interface FileScreenProps {
  assetId: string;
  title: string;
}

export type LoadScreen = () => Promise<{ default: ComponentType<FileScreenProps> }>;

// One lazy component for each way of loading it, so that a screen that loaded stays loaded.
const screens = new Map<LoadScreen, ComponentType<FileScreenProps>>();
function screenOf(load: LoadScreen): ComponentType<FileScreenProps> {
  let screen = screens.get(load);
  if (!screen) screens.set(load, (screen = lazy(load)));
  return screen;
}

class LoadBoundary extends Component<{ onRetry: () => void; useOld?: () => void; children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    const { onRetry, useOld, children } = this.props;
    return this.state.failed ? <EditorLoadFailed onRetry={onRetry} useOld={useOld} /> : children;
  }
}

/** `loading` is what is said while it loads. `useOld` is offered when it cannot be loaded at all. */
export const LazyScreen: React.FC<FileScreenProps & { load: LoadScreen; loading: string; useOld?: () => void }> = ({ load, loading, useOld, ...props }) => {
  const [attempt, setAttempt] = useState(0);
  const Screen = screenOf(load);
  const retry = () => {
    // A lazy component keeps its failed import for good.
    screens.delete(load);
    setAttempt((n) => n + 1);
  };
  return (
    <LoadBoundary key={attempt} onRetry={retry} useOld={useOld}>
      <Suspense
        fallback={
          <p role="status" className="flex-1 p-8 text-center text-sm text-muted-foreground">
            {loading}
          </p>
        }
      >
        <Screen {...props} />
      </Suspense>
    </LoadBoundary>
  );
};
