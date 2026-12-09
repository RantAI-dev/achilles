import { useCallback, useState } from 'react';
import { DEFAULT_STAGE_VIEW, type StageMode, type StageViewState } from './stageLayout';

export interface StageViewControls {
  view: StageViewState;
  /** Replaces the whole state; pass it as `onViewChange` to StageView. */
  setView: (next: StageViewState) => void;
  setMode: (mode: StageMode) => void;
  /** Pins `identity`, or unpins it when it is already pinned. */
  togglePin: (identity: string) => void;
  setHideSelf: (hide: boolean) => void;
}

export function useStageViewState(initial: StageViewState = DEFAULT_STAGE_VIEW): StageViewControls {
  const [view, setView] = useState<StageViewState>(initial);

  const setMode = useCallback((mode: StageMode) => setView((v) => ({ ...v, mode })), []);
  const togglePin = useCallback(
    (identity: string) =>
      setView((v) => ({ ...v, pinnedIdentity: v.pinnedIdentity === identity ? null : identity })),
    []
  );
  const setHideSelf = useCallback((hideSelf: boolean) => setView((v) => ({ ...v, hideSelf })), []);

  return { view, setView, setMode, togglePin, setHideSelf };
}
