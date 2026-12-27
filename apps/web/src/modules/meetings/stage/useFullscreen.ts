import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

export interface FullscreenControl {
  /** True while the element in `ref` is the browser's fullscreen element. */
  isFullscreen: boolean;
  /** False when the browser refuses fullscreen (`document.fullscreenEnabled` is not true). Hide the button then. */
  supported: boolean;
  enter: () => Promise<void>;
  exit: () => Promise<void>;
  toggle: () => Promise<void>;
}

function fullscreenSupported(): boolean {
  return typeof document !== 'undefined' && document.fullscreenEnabled === true;
}

/**
 * Browser fullscreen for one element. `enter` and `exit` never throw: a refused request (for
 * example one made without a user gesture) leaves `isFullscreen` truthful, so the button stays
 * correct. Leaving the page while fullscreen exits it, so a stage that unmounts leaves no
 * fullscreen behind.
 */
export function useFullscreen(ref: RefObject<HTMLElement | null>): FullscreenControl {
  const [isFullscreen, setIsFullscreen] = useState(false);
  const enteredRef = useRef<HTMLElement | null>(null);
  const supported = fullscreenSupported();

  useEffect(() => {
    const sync = () => {
      setIsFullscreen(ref.current !== null && document.fullscreenElement === ref.current);
    };
    document.addEventListener('fullscreenchange', sync);
    return () => {
      document.removeEventListener('fullscreenchange', sync);
    };
  }, [ref]);

  useEffect(
    () => () => {
      const entered = enteredRef.current;
      if (entered && document.fullscreenElement === entered && typeof document.exitFullscreen === 'function') {
        void Promise.resolve(document.exitFullscreen()).catch(() => undefined);
      }
    },
    []
  );

  const enter = useCallback(async () => {
    const element = ref.current;
    if (!element || !fullscreenSupported() || typeof element.requestFullscreen !== 'function') return;
    try {
      enteredRef.current = element;
      await element.requestFullscreen();
    } catch {
      // `enteredRef` stays: when it was asked for twice, the browser may refuse one and grant the other.
      setIsFullscreen(document.fullscreenElement === element);
    }
  }, [ref]);

  const exit = useCallback(async () => {
    if (!document.fullscreenElement || typeof document.exitFullscreen !== 'function') return;
    try {
      await document.exitFullscreen();
    } catch {
      setIsFullscreen(document.fullscreenElement === ref.current);
    }
  }, [ref]);

  const toggle = useCallback(async () => {
    if (isFullscreen) {
      await exit();
    } else {
      await enter();
    }
  }, [enter, exit, isFullscreen]);

  return { isFullscreen, supported, enter, exit, toggle };
}
