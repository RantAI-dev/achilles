/** A field that goes away before the person is done with it hands on what it holds. */
import { useLayoutEffect, useRef } from 'react';

/** The returned call says that the person is done, so that nothing is handed on. */
export function useUnfinished(text: string, onGone: (text: string) => void): () => void {
  const latest = useRef({ text, onGone });
  latest.current = { text, onGone };
  const done = useRef(false);
  const here = useRef(false);
  useLayoutEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
      // Strict mode takes an effect down and sets it up again at once.
      queueMicrotask(() => !here.current && !done.current && latest.current.onGone(latest.current.text));
    };
  }, []);
  return () => void (done.current = true);
}
