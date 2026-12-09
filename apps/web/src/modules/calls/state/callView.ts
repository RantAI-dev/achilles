/** The corners a floating call window can sit in. */
export type CallCorner = 'tl' | 'tr' | 'bl' | 'br';
export type CallViewMode = 'floating' | 'expanded';

export interface CallViewState {
  mode: CallViewMode;
  corner: CallCorner;
}

export const INITIAL_CALL_VIEW: CallViewState = { mode: 'floating', corner: 'br' };

export type CallViewAction =
  | { type: 'expand' }
  | { type: 'minimize' }
  | { type: 'corner'; corner: CallCorner }
  | { type: 'reset' };

/** Held by CallLayer, which never unmounts, so the view survives a module change. */
export function callViewReducer(state: CallViewState, action: CallViewAction): CallViewState {
  switch (action.type) {
    case 'expand':
      return state.mode === 'expanded' ? state : { ...state, mode: 'expanded' };
    case 'minimize':
      return state.mode === 'floating' ? state : { ...state, mode: 'floating' };
    case 'corner':
      return state.corner === action.corner ? state : { ...state, corner: action.corner };
    case 'reset':
      return state === INITIAL_CALL_VIEW ||
        (state.mode === INITIAL_CALL_VIEW.mode && state.corner === INITIAL_CALL_VIEW.corner)
        ? state
        : INITIAL_CALL_VIEW;
  }
}

function cornerOf(top: boolean, left: boolean): CallCorner {
  return `${top ? 't' : 'b'}${left ? 'l' : 'r'}` as CallCorner;
}

/** The corner nearest to a point: left of the middle is left, above the middle is top. */
export function snapCorner(x: number, y: number, viewportWidth: number, viewportHeight: number): CallCorner {
  return cornerOf(y < viewportHeight / 2, x < viewportWidth / 2);
}

/** The neighbouring corner for an arrow key, or the same corner when the key does not move it. */
export function nextCorner(corner: CallCorner, key: string): CallCorner {
  const top = corner[0] === 't';
  const left = corner[1] === 'l';
  switch (key) {
    case 'ArrowLeft':
      return cornerOf(top, true);
    case 'ArrowRight':
      return cornerOf(top, false);
    case 'ArrowUp':
      return cornerOf(true, left);
    case 'ArrowDown':
      return cornerOf(false, left);
    default:
      return corner;
  }
}
