/** On a touch screen a drag starts only after a press that stays put, like the iOS home screen. */
export const HOLD_MS = 380;
/** The finger may drift this far (px) during the press; further than that it is a scroll. */
export const HOLD_SLOP = 8;

export type HoldState = 'pending' | 'armed' | 'cancelled';

export interface Hold {
  readonly state: HoldState;
  /** Feed every pointer move; moving past the slop before the press has armed cancels it. */
  move(x: number, y: number): HoldState;
  cancel(): void;
}

/** Only fingers wait; a mouse or pen drags at once. */
export const needsHold = (pointerType: string) => pointerType === 'touch';

export function startHold(x: number, y: number, onArm: () => void, ms = HOLD_MS): Hold {
  let state: HoldState = 'pending';
  const timer = setTimeout(() => {
    if (state !== 'pending') return;
    state = 'armed';
    onArm();
  }, ms);
  return {
    get state() {
      return state;
    },
    move(nx, ny) {
      if (state === 'pending' && Math.hypot(nx - x, ny - y) > HOLD_SLOP) {
        state = 'cancelled';
        clearTimeout(timer);
      }
      return state;
    },
    cancel() {
      if (state === 'pending') state = 'cancelled';
      clearTimeout(timer);
    },
  };
}
