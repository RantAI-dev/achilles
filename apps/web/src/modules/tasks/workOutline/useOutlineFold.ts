import { useCallback } from 'react';
import { create } from 'zustand';
import { registerStoreReset } from '../../../store/resetRegistry';
import { startsFolded, type OutlineSource } from './tree';

interface FoldState {
  /** Per list, what the person opened or closed; anything absent follows `startsFolded`. */
  scopes: Record<string, Record<string, boolean>>;
  set: (scope: string, folds: Record<string, boolean>) => void;
}

/** Kept in memory, so opening an item and coming back finds the list as it was left. */
const useFoldStore = create<FoldState>((set) => ({
  scopes: {},
  set: (scope, folds) =>
    set((state) => ({ scopes: { ...state.scopes, [scope]: { ...state.scopes[scope], ...folds } } })),
}));

registerStoreReset(() => useFoldStore.setState({ scopes: {} }));

const NONE: Record<string, boolean> = {};

export interface OutlineFold {
  isFolded: (item: OutlineSource) => boolean;
  setFolded: (id: string, folded: boolean) => void;
  /** Closes everything when anything is open, and opens everything otherwise. */
  toggleAll: (items: readonly OutlineSource[]) => void;
}

export function useOutlineFold(scope: string): OutlineFold {
  const folds = useFoldStore((state) => state.scopes[scope] ?? NONE);
  const store = useFoldStore((state) => state.set);
  const isFolded = useCallback((item: OutlineSource) => folds[item.id] ?? startsFolded(item), [folds]);
  const setFolded = useCallback((id: string, folded: boolean) => store(scope, { [id]: folded }), [store, scope]);
  const toggleAll = useCallback(
    (items: readonly OutlineSource[]) => {
      const close = items.some((item) => !isFolded(item));
      store(scope, Object.fromEntries(items.map((item) => [item.id, close])));
    },
    [store, scope, isFolded],
  );
  return { isFolded, setFolded, toggleAll };
}
