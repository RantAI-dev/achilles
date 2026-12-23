/* What presenting asks of the browser: the whole screen, a screen that stays awake, and Back. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useIsPhone } from '../../../../lib/phone';
import { usePhoneBack } from '../../../../lib/usePhoneBack';
import { useFullscreen } from '../../../meetings/stage/useFullscreen';

/** Full screen lost within this of opening another window is that window's doing, not a way out. */
const SPARED_MS = 2000;

function useWakeLock(): void {
  useEffect(() => {
    let lock: WakeLockSentinel | undefined;
    let done = false;
    const ask = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const got = await navigator.wakeLock?.request('screen');
        if (done) await got?.release();
        else lock = got;
      } catch {
        // The browser may refuse, for example on low battery: the show goes on.
      }
    };
    void ask();
    // The browser drops the lock of a page that is hidden.
    document.addEventListener('visibilitychange', ask);
    return () => {
      done = true;
      document.removeEventListener('visibilitychange', ask);
      void lock?.release();
    };
  }, []);
}

export function useScreen(onEnd: (reason?: 'empty') => void) {
  const [over, setOver] = useState<{ reason?: 'empty' } | null>(null);
  const end = useCallback((reason?: 'empty') => setOver((held) => held ?? { reason }), []);
  usePhoneBack(useIsPhone() && !over, () => end());
  // Declared after the line above: its step of the history is let go before the caller takes us away.
  useEffect(() => {
    if (over) onEnd(over.reason);
    // Once: the caller may pass a new function on every render.
  }, [over]);

  // The whole page, so that what is drawn beside the overlay stays visible.
  const root = useRef<HTMLElement | null>(document.documentElement);
  const { isFullscreen, enter } = useFullscreen(root);
  useEffect(() => void enter(), [enter]);
  const spared = useRef(0);
  const spare = useCallback(() => void (spared.current = Date.now()), []);
  const was = useRef(false);
  useEffect(() => {
    if (was.current && !isFullscreen && Date.now() - spared.current > SPARED_MS) end();
    was.current = isFullscreen;
  }, [isFullscreen, end]);

  useWakeLock();
  return { end, spare };
}

/** The dialog holds Tab; this holds what moves the focus by code. */
export function useHeldFocus(root: HTMLElement | null): void {
  useEffect(() => {
    if (!root) return;
    const hold = (event: FocusEvent) => {
      const to = event.target as Element;
      // The dialog's own guards take the focus for a moment to carry Tab round.
      if (!root.contains(to) && !to.matches('[data-base-ui-focus-guard]')) root.focus();
    };
    document.addEventListener('focusin', hold);
    return () => document.removeEventListener('focusin', hold);
  }, [root]);
}
