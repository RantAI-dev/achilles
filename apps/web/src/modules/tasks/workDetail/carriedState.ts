import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { registerStoreReset } from '../../../store/resetRegistry';
import { peekSwitchedAt } from './workPeek';

// The latest value of each carried state on screen. It stays a moment after leaving the screen,
// because the center peek's dialog mounts its content one update after the side panel goes away.
const live = new Map<string, unknown>();
const leaving = new Map<string, ReturnType<typeof setTimeout>>();
const GRACE_MS = 1000;
registerStoreReset(() => {
  for (const timer of leaving.values()) clearTimeout(timer);
  leaving.clear();
  live.clear();
});

/** useState that survives the panel being mounted again when the peek switches between side and center. */
export function useCarriedState<T>(key: string, initial: () => T): [T, Dispatch<SetStateAction<T>>] {
  // Only across a peek switch: opening another item, or the same one again, starts fresh as before.
  const [value, setValue] = useState<T>(() =>
    live.has(key) && Date.now() - peekSwitchedAt() < GRACE_MS ? (live.get(key) as T) : initial()
  );
  useEffect(() => {
    clearTimeout(leaving.get(key));
    leaving.delete(key);
    live.set(key, value);
  }, [key, value]);
  useEffect(
    () => () => {
      leaving.set(
        key,
        setTimeout(() => {
          leaving.delete(key);
          live.delete(key);
        }, GRACE_MS)
      );
    },
    [key]
  );
  return [value, setValue];
}
