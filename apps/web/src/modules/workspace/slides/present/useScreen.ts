/* What presenting asks of the browser: the whole screen, a screen that stays awake, and Back. */
import { useCallback, useEffect, useRef, useState } from 'react';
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
  // At every width: a mouse has a Back button too, and it must not leave the deck before an audience.
  usePhoneBack(!over, () => end());
  // Declared after the line above: its step of the history is let go before the caller takes us away.
  useEffect(() => {
    if (over) onEnd(over.reason);
    // Once: the caller may pass a new function on every render.
  }, [over]);

  // The whole page, so that what is drawn beside the overlay stays visible.
  const root = useRef<HTMLElement | null>(document.documentElement);
  const spared = useRef(0);
  const spare = useCallback(() => void (spared.current = Date.now()), []);
  /** A clean-up of this component is leaving the full screen, which the browser says only later. */
  const leaving = useRef(false);
  // Declared before `useFullscreen`: taken away before its clean-up can leave the full screen.
  useEffect(() => {
    // Of this mount only: what an earlier one saw says nothing here.
    let had = false;
    const changed = () => {
      const full = document.fullscreenElement === root.current;
      if (had && !full && !leaving.current && Date.now() - spared.current > SPARED_MS) end();
      if (!full) leaving.current = false;
      had = full;
    };
    document.addEventListener('fullscreenchange', changed);
    return () => document.removeEventListener('fullscreenchange', changed);
  }, [end]);
  const { enter, exit } = useFullscreen(root);
  const up = useRef(false);
  useEffect(() => {
    up.current = true;
    void enter().then(() => {
      // Granted only after the show was gone: nobody else would leave it.
      if (!up.current && document.fullscreenElement === root.current) void exit();
    });
    return () => void (up.current = false);
  }, [enter]);
  // Declared after `useFullscreen`: its clean-up has asked to leave, and the full screen is still there.
  useEffect(
    () => () => {
      leaving.current = document.fullscreenElement === root.current;
      spared.current = 0;
    },
    [],
  );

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
