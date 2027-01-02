import { Component, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '../ui/button';
import { isChunkLoadError, LazyRetryContext, nextLazyRetryGeneration } from '../../lib/lazyLoad';
import { useCalls } from '../../modules/calls/callsContext';
import { useHasActiveMeeting } from '../../modules/meetings/state/activeMeetingStore';

export interface LazyLoadBoundaryProps {
  /** Changing it clears the failure state, so navigating elsewhere works at once. */
  resetKey?: string | number | null;
  label?: string;
  compact?: boolean;
  /** Portal container for the error UI. Explicitly null renders nothing (the meetings slot when away). */
  portalTarget?: HTMLElement | null;
  extraAction?: { label: string; onClick: () => void };
  onReload?: () => void;
  children: ReactNode;
}

interface BoundaryState {
  loadError: unknown;
  nonLoadError: unknown;
  failures: number;
  generation: number;
  resetKeyValue: string | number | null | undefined;
}

type BoundaryProps = LazyLoadBoundaryProps & { hasLiveMedia: boolean };

class LazyBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = {
    loadError: null,
    nonLoadError: null,
    failures: 0,
    generation: nextLazyRetryGeneration(),
    resetKeyValue: this.props.resetKey,
  };
  private retryButton: HTMLButtonElement | null = null;
  private alertBox: HTMLDivElement | null = null;

  static getDerivedStateFromError(error: unknown): Partial<BoundaryState> {
    // Only chunk failures belong here; anything else is rethrown in render to an outer boundary.
    return isChunkLoadError(error)
      ? { loadError: error, nonLoadError: null }
      : { loadError: null, nonLoadError: error };
  }

  static getDerivedStateFromProps(
    props: BoundaryProps,
    state: BoundaryState,
  ): Partial<BoundaryState> | null {
    if (props.resetKey !== state.resetKeyValue) {
      return {
        resetKeyValue: props.resetKey,
        loadError: null,
        nonLoadError: null,
        failures: 0,
        // Returning to a module that failed earlier should try loading it again instead of replaying its cached rejection.
        generation: state.loadError !== null ? nextLazyRetryGeneration() : state.generation,
      };
    }
    return null;
  }

  componentDidCatch(error: unknown): void {
    if (isChunkLoadError(error)) {
      this.setState((prev) => ({ failures: prev.failures + 1 }));
    }
  }

  private focusRetryIfNeeded(): void {
    const focused = document.activeElement;
    if (!(this.alertBox && focused && this.alertBox.contains(focused))) {
      this.retryButton?.focus();
    }
  }

  componentDidMount(): void {
    if (this.state.loadError !== null) this.focusRetryIfNeeded();
  }

  componentDidUpdate(_prevProps: BoundaryProps, prevState: BoundaryState): void {
    if (prevState.loadError === null && this.state.loadError !== null) {
      this.focusRetryIfNeeded();
    }
  }

  private retry = (): void => {
    this.setState({ generation: nextLazyRetryGeneration(), loadError: null });
  };

  render(): ReactNode {
    const { loadError, nonLoadError, failures, generation } = this.state;
    if (nonLoadError !== null) throw nonLoadError;

    const { label = 'this page', compact, portalTarget, extraAction, hasLiveMedia } = this.props;
    const onReload = this.props.onReload ?? (() => window.location.reload());
    // A second failure while online usually means a stale deploy: the new bundle is gone.
    const stale =
      failures >= 2 && (typeof navigator === 'undefined' || navigator.onLine !== false);

    let content: ReactNode = this.props.children;
    if (loadError !== null) {
      if (portalTarget === null) {
        content = null;
      } else {
        const fallback = (
          <div
            ref={(el) => {
              this.alertBox = el;
            }}
            role="alert"
            className={
              compact
                ? 'flex flex-col items-center justify-center gap-2 border border-border bg-background px-4 py-6 text-center text-foreground'
                : 'flex h-full w-full flex-1 flex-col items-center justify-center gap-3 bg-background p-8 text-center text-foreground'
            }
          >
            <h2 className={compact ? 'text-sm font-semibold' : 'text-lg font-semibold'}>
              {"Couldn't load " + label}
            </h2>
            <p className="text-sm text-muted-foreground">Check your connection and try again.</p>
            {stale && hasLiveMedia && (
              <p className="text-sm text-muted-foreground">
                A newer version may be available. Finish your call or meeting before reloading.
              </p>
            )}
            {stale && !hasLiveMedia && (
              <p className="text-sm text-muted-foreground">
                A newer version of the app may be available.
              </p>
            )}
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                ref={(el) => {
                  this.retryButton = el;
                }}
                type="button"
                size={compact ? 'sm' : 'md'}
                onClick={this.retry}
              >
                Try again
              </Button>
              {stale && !hasLiveMedia && (
                <Button type="button" variant="outline" size={compact ? 'sm' : 'md'} onClick={onReload}>
                  Reload page
                </Button>
              )}
              {extraAction && (
                <Button
                  type="button"
                  variant="ghost"
                  size={compact ? 'sm' : 'md'}
                  onClick={extraAction.onClick}
                >
                  {extraAction.label}
                </Button>
              )}
            </div>
          </div>
        );
        content = portalTarget ? createPortal(fallback, portalTarget) : fallback;
      }
    }

    return <LazyRetryContext.Provider value={generation}>{content}</LazyRetryContext.Provider>;
  }
}

/**
 * Catches failed dynamic imports around a lazy module and offers a retry that really reloads
 * the chunk. Non-load errors are rethrown untouched. After two failures it offers a page
 * reload for a stale deploy, unless a call or meeting is live in this tab.
 */
export function LazyLoadBoundary(props: LazyLoadBoundaryProps) {
  const hasActiveMeeting = useHasActiveMeeting();
  const calls = useCalls();
  const hasLiveMedia = hasActiveMeeting || calls.state.phase !== 'idle';
  return <LazyBoundary {...props} hasLiveMedia={hasLiveMedia} />;
}
