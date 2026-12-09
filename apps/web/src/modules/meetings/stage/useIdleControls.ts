import { useEffect, useState, type RefObject } from 'react';

const ACTIVITY_EVENTS = ['pointermove', 'pointerdown', 'keydown'] as const;

/** The user is in the controls: focus is inside one, or one is open (a menu, the device list). */
function controlsHeld(root: HTMLElement): boolean {
  const active = root.ownerDocument.activeElement;
  if (active && root.contains(active) && active.closest('[data-controls]')) return true;
  return root.querySelector('[data-controls] [aria-expanded="true"]') !== null;
}

export interface IdleControlsOptions {
  /** Quiet time before the controls hide. */
  idleMs?: number;
  /** When false the controls are always visible. */
  enabled: boolean;
}

/**
 * Whether the controls in `ref` are visible. They hide after `idleMs` with no pointer movement,
 * press or key press inside the element, and show again on any of them or on focus. They stay
 * visible while focus or an open menu is inside a `[data-controls]` element. Hidden controls
 * should get `opacity-0 pointer-events-none` but stay in the tab order, so focusing one shows them.
 */
export function useIdleControls(
  ref: RefObject<HTMLElement | null>,
  { idleMs = 3000, enabled }: IdleControlsOptions
): boolean {
  const [idle, setIdle] = useState(false);

  useEffect(() => {
    const root = ref.current;
    if (!enabled || !root) {
      setIdle(false);
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const hide = () => {
      // Still in use: check again after another idle period, so the controls hide once it ends.
      if (controlsHeld(root)) {
        schedule();
        return;
      }
      setIdle(true);
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(hide, idleMs);
    };
    const wake = () => {
      setIdle(false);
      schedule();
    };

    for (const type of ACTIVITY_EVENTS) root.addEventListener(type, wake);
    root.addEventListener('focusin', wake);
    wake();

    return () => {
      clearTimeout(timer);
      for (const type of ACTIVITY_EVENTS) root.removeEventListener(type, wake);
      root.removeEventListener('focusin', wake);
    };
  }, [enabled, idleMs, ref]);

  return !enabled || !idle;
}
