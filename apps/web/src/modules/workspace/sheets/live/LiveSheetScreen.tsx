// Loads the sheet screen with its editor only when it is shown. Nothing here may import yjs or the
// sheet editor: the Drive loads this file.
import React, { Component, lazy, Suspense, useState, type ComponentType } from 'react';
import { EditorLoadFailed } from '../../docs/LiveDocScreen';

export interface SheetScreenProps {
  assetId: string;
  title: string;
}

type Load = () => Promise<{ default: ComponentType<SheetScreenProps> }>;

const loadScreen: Load = () => import('./SheetScreen');

// One lazy component for each way of loading it, so that a screen that loaded stays loaded.
const screens = new Map<Load, ComponentType<SheetScreenProps>>();
function screenOf(load: Load): ComponentType<SheetScreenProps> {
  let screen = screens.get(load);
  if (!screen) screens.set(load, (screen = lazy(load)));
  return screen;
}

class LoadBoundary extends Component<{ onRetry: () => void; children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? <EditorLoadFailed onRetry={this.props.onRetry} /> : this.props.children;
  }
}

/** `load` is for tests; the default loads the screen. */
export const LiveSheetScreen: React.FC<SheetScreenProps & { load?: Load }> = ({ load = loadScreen, ...props }) => {
  const [attempt, setAttempt] = useState(0);
  const Screen = screenOf(load);
  const retry = () => {
    // A lazy component keeps its failed import for good.
    screens.delete(load);
    setAttempt((n) => n + 1);
  };
  return (
    <LoadBoundary key={attempt} onRetry={retry}>
      <Suspense
        fallback={
          <p role="status" className="flex-1 p-8 text-center text-sm text-muted-foreground">
            Loading sheet…
          </p>
        }
      >
        <Screen {...props} />
      </Suspense>
    </LoadBoundary>
  );
};
