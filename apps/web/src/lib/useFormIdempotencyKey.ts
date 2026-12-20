import { useCallback, useEffect, useRef } from 'react';
import { randomUuid } from './randomUuid';

/**
 * One `Idempotency-Key` per open form session, so a retry after a lost reply replays the create
 * the server already committed instead of duplicating it. The key is minted when the form opens
 * (or its `resetKey` identity changes while open) and cleared when it closes or `reset()` runs
 * after a successful create. Field edits never rotate it: changing the body under the same key
 * is exactly what the server answers with a 409 the user must see.
 */
export function useFormIdempotencyKey(
  active: boolean,
  resetKey?: string
): { getKey: () => string; reset: () => void } {
  const keyRef = useRef('');
  const identityRef = useRef<string | null>(null);
  const seenRef = useRef<string | null>(null);

  useEffect(() => {
    seenRef.current = resetKey ?? null;
    if (!active) {
      keyRef.current = '';
      identityRef.current = null;
      return;
    }
    if (identityRef.current !== (resetKey ?? null) || keyRef.current === '') {
      keyRef.current = randomUuid();
      identityRef.current = resetKey ?? null;
    }
  }, [active, resetKey]);

  const getKey = useCallback(() => {
    if (keyRef.current === '') {
      keyRef.current = randomUuid();
      identityRef.current = seenRef.current;
    }
    return keyRef.current;
  }, []);

  const reset = useCallback(() => {
    keyRef.current = '';
    identityRef.current = seenRef.current;
  }, []);

  return { getKey, reset };
}
