import { createContext, createElement, lazy, useContext, type ComponentType, type FC, type LazyExoticComponent } from 'react';

const CHUNK_LOAD_BRAND = Symbol('ChunkLoadError');

/** A module load that failed. `cause` keeps the original error for logging. */
export class ChunkLoadError extends Error {
  readonly [CHUNK_LOAD_BRAND] = true;
  declare cause?: unknown;

  constructor(message = 'Failed to load this page', options?: { cause?: unknown }) {
    super(message);
    this.name = 'ChunkLoadError';
    if (options && 'cause' in options) this.cause = options.cause;
  }
}

// Native chunk failures differ per browser, so match their shapes, not one message.
const CHUNK_MESSAGE =
  /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Loading chunk .* failed|Unable to preload CSS/i;

/** True for our ChunkLoadError and for a native dynamic-import failure. */
export function isChunkLoadError(error: unknown): boolean {
  if (error instanceof ChunkLoadError) return true;
  if ((typeof error === 'object' && error !== null) || typeof error === 'function') {
    const record = error as Record<string | symbol, unknown>;
    if (record[CHUNK_LOAD_BRAND] === true) return true;
    if (record.name === 'ChunkLoadError') return true;
    const message = record.message;
    if (typeof message === 'string' && CHUNK_MESSAGE.test(message)) return true;
  }
  return false;
}

/** Generation counter a boundary bumps on mount and on "Try again" so a failed lazy() is replaced, not rethrown. */
export const LazyRetryContext = createContext<number>(0);

let nextGeneration = 1;

/** Returns a fresh monotonic token so even a remounted boundary retries a previously failed loader. */
export function nextLazyRetryGeneration(): number {
  return nextGeneration++;
}

/**
 * Like React.lazy, but retryable: React.lazy caches a rejected import forever, so this wrapper
 * swaps in a fresh lazy() when the surrounding boundary mounts fresh or bumps the retry token.
 * Once the module has loaded it is kept, so a later retry elsewhere never re-suspends a loaded sibling.
 */
// Two shapes: infer the component type like React.lazy, or name its props type explicitly.
export function lazyWithRetry<T extends ComponentType<any>>(loader: () => Promise<{ default: T }>): T;
export function lazyWithRetry<P extends object>(
  loader: () => Promise<{ default: ComponentType<P> }>,
): ComponentType<P>;
export function lazyWithRetry(loader: () => Promise<{ default: ComponentType<any> }>): ComponentType<any> {
  const cache: {
    resolved: boolean;
    failed: boolean;
    failedAtGeneration: number;
    component: LazyExoticComponent<ComponentType<any>> | null;
  } = {
    resolved: false,
    failed: false,
    failedAtGeneration: -1,
    component: null,
  };

  const makeLazy = () =>
    lazy(async () => {
      try {
        const loaded = await loader();
        cache.resolved = true;
        cache.failed = false;
        cache.failedAtGeneration = -1;
        return loaded;
      } catch (error) {
        // Record the latest issued token so concurrent mounted boundaries share this failure
        // instead of overwriting each other, while any later retry or remount gets a higher token.
        cache.failed = true;
        cache.failedAtGeneration = nextGeneration - 1;
        throw error instanceof ChunkLoadError
          ? error
          : new ChunkLoadError('Failed to load this page', { cause: error });
      }
    });

  const Wrapper: FC<any> = (props) => {
    const generation = useContext(LazyRetryContext);
    if (!cache.component || (!cache.resolved && cache.failed && generation > cache.failedAtGeneration)) {
      cache.failed = false;
      cache.component = makeLazy();
    }
    const Inner = cache.component;
    return createElement(Inner, props);
  };
  Wrapper.displayName = 'LazyWithRetry';
  return Wrapper;
}
